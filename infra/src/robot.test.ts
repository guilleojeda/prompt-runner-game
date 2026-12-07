import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { createAuthenticationResources } from './auth.js';
import {
  createRobotResources,
  DRAFT_LOG_GROUP_NAME,
  SIGNUP_TRIGGER_LAMBDA_NAME,
  SIGNUP_TRIGGER_LOG_GROUP_NAME,
} from './robot.js';

const privateLimits = {
  savedRobots: 'saved-robots-parameter',
  activeGlobal: 'active-attempts-parameter',
  dailyGlobalUsd: 'global-budget-parameter',
  dailyUserUsd: 'user-budget-parameter',
  rates: {
    input: 'input-token-rate-parameter',
    output: 'output-token-rate-parameter',
    cacheRead: 'cache-read-token-rate-parameter',
    cacheWrite: 'cache-write-token-rate-parameter',
  },
  apiThrottle: {
    rate: 19,
    burst: 31,
    draftRate: 7,
    draftBurst: 9,
    writeRate: 5,
    writeBurst: 8,
    attemptRate: 3,
    attemptBurst: 6,
    cancelRate: 11,
    cancelBurst: 13,
  },
};

const synthesizeRobotResources = () => {
  const stack = new cdk.Stack();
  const authentication = createAuthenticationResources(stack, {
    region: 'us-east-1',
    productionWebOrigin: 'https://game.example.test/',
    identityRateLimit: 37,
  });
  createRobotResources(stack, {
    authentication,
    productionWebOrigin: 'https://game.example.test',
    limits: privateLimits,
  });
  return Template.fromStack(stack);
};

// Match the existing infrastructure suites' CDK startup allowance.
describe('robot infrastructure', { timeout: 15_000 }, () => {
  it('sets operational log retention to thirty days', () => {
    const template = synthesizeRobotResources();

    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: DRAFT_LOG_GROUP_NAME,
      RetentionInDays: 30,
    });
  });

  it('passes private execution limits to the API Lambda without adding defaults', () => {
    const template = synthesizeRobotResources();

    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'prompt-runner-game-draft-api',
      Environment: {
        Variables: Match.objectLike({
          SAVED_ROBOTS_LIMIT: 'saved-robots-parameter',
          ATTEMPT_ACTIVE_GLOBAL_LIMIT: 'active-attempts-parameter',
          BEDROCK_DAILY_GLOBAL_BUDGET_USD: 'global-budget-parameter',
          BEDROCK_DAILY_USER_BUDGET_USD: 'user-budget-parameter',
          BEDROCK_INPUT_USD_PER_MILLION_TOKENS: 'input-token-rate-parameter',
          BEDROCK_OUTPUT_USD_PER_MILLION_TOKENS: 'output-token-rate-parameter',
          BEDROCK_CACHE_READ_USD_PER_MILLION_TOKENS: 'cache-read-token-rate-parameter',
          BEDROCK_CACHE_WRITE_USD_PER_MILLION_TOKENS: 'cache-write-token-rate-parameter',
        }),
      },
    });
  });

  it('attaches a least-privilege Cognito marker trigger without a pool/client cycle', () => {
    const template = synthesizeRobotResources();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: SIGNUP_TRIGGER_LAMBDA_NAME,
      Timeout: 5,
      Environment: { Variables: { DRAFT_TABLE_NAME: Match.anyValue() } },
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: SIGNUP_TRIGGER_LOG_GROUP_NAME,
      RetentionInDays: 30,
    });
    const pools = Object.values(template.findResources('AWS::Cognito::UserPool'));
    expect(pools).toHaveLength(1);
    expect(pools[0].Properties.LambdaConfig.PostConfirmation).toEqual({
      'Fn::GetAtt': [expect.any(String), 'Arn'],
    });
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 'cognito-idp.amazonaws.com',
    });
    const permission = Object.values(template.findResources('AWS::Lambda::Permission')).find(
      (resource) => resource.Properties.Principal === 'cognito-idp.amazonaws.com',
    );
    expect(JSON.stringify(permission?.Properties.SourceArn)).toContain('4LuUPZZFf');
    expect(JSON.stringify(permission?.Properties.SourceArn)).not.toContain('UserPool');
    const resources = template.toJSON().Resources as Record<
      string,
      { Type?: string; DependsOn?: string | string[] }
    >;
    const permissionLogicalId = Object.entries(resources).find(
      ([, resource]) => resource.Type === 'AWS::Lambda::Permission',
    )?.[0];
    const poolLogicalId = Object.entries(resources).find(
      ([, resource]) => resource.Type === 'AWS::Cognito::UserPool',
    )?.[0];
    const poolDependencies = poolLogicalId ? resources[poolLogicalId]?.DependsOn : undefined;
    expect(Array.isArray(poolDependencies) ? poolDependencies : [poolDependencies]).toContain(
      permissionLogicalId,
    );
    const roles = Object.values(template.findResources('AWS::IAM::Policy'));
    const markerPolicy = roles.find((resource) =>
      resource.Properties.PolicyDocument.Statement.some(
        (statement: { Sid?: string }) => statement.Sid === 'WriteSignupMarker',
      ),
    );
    expect(markerPolicy).toBeDefined();
    const markerStatement = markerPolicy?.Properties.PolicyDocument.Statement.find(
      (statement: { Sid?: string }) => statement.Sid === 'WriteSignupMarker',
    );
    expect(markerStatement?.Action).toEqual('dynamodb:PutItem');
    expect(JSON.stringify(markerStatement)).not.toContain('DeleteItem');
  });

  it('sets stage throttles and stricter write overrides while keeping cancellation independent', () => {
    const template = synthesizeRobotResources();
    const stages = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'));
    expect(stages).toHaveLength(1);
    expect(stages[0].Properties).toMatchObject({
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: {
        ThrottlingRateLimit: privateLimits.apiThrottle.rate,
        ThrottlingBurstLimit: privateLimits.apiThrottle.burst,
      },
      RouteSettings: {
        'PUT /draft': {
          ThrottlingRateLimit: privateLimits.apiThrottle.draftRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.draftBurst,
        },
        'PUT /robots/{uuid}': {
          ThrottlingRateLimit: privateLimits.apiThrottle.writeRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.writeBurst,
        },
        'DELETE /robots/{uuid}': {
          ThrottlingRateLimit: privateLimits.apiThrottle.writeRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.writeBurst,
        },
        'POST /attempts': {
          ThrottlingRateLimit: privateLimits.apiThrottle.attemptRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.attemptBurst,
        },
        'POST /attempts/{attemptId}/cancel': {
          ThrottlingRateLimit: privateLimits.apiThrottle.cancelRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.cancelBurst,
        },
        'POST /analytics/signup-claim': {
          ThrottlingRateLimit: privateLimits.apiThrottle.writeRate,
          ThrottlingBurstLimit: privateLimits.apiThrottle.writeBurst,
        },
      },
    });
    expect(stages[0].Properties.RouteSettings).not.toHaveProperty('GET /attempts/{attemptId}');
  });

  it('updates the default stage only after the API Lambda resource', () => {
    const resources = synthesizeRobotResources().toJSON().Resources as Record<
      string,
      {
        Type?: string;
        Properties?: { FunctionName?: unknown };
        DependsOn?: string | string[];
      }
    >;
    const stage = Object.entries(resources).find(
      ([, resource]) => resource.Type === 'AWS::ApiGatewayV2::Stage',
    );
    const apiFunction = Object.entries(resources).find(
      ([, resource]) =>
        resource.Type === 'AWS::Lambda::Function' &&
        resource.Properties?.FunctionName === 'prompt-runner-game-draft-api',
    );

    expect(stage).toBeDefined();
    expect(apiFunction).toBeDefined();
    const dependencies = stage?.[1].DependsOn;
    const dependencyIds = Array.isArray(dependencies) ? dependencies : [dependencies];
    expect(dependencyIds).toContain(apiFunction?.[0]);
    const routeIds = Object.entries(resources)
      .filter(([, resource]) => resource.Type === 'AWS::ApiGatewayV2::Route')
      .map(([logicalId]) => logicalId);
    expect(dependencyIds).toEqual(expect.arrayContaining(routeIds));
  });
});
