import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import {
  aws_apigatewayv2 as apigatewayv2,
  aws_apigatewayv2_authorizers as authorizers,
  aws_apigatewayv2_integrations as integrations,
  aws_dynamodb as dynamodb,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  APPLICATION_USER_POOL_ID,
  AuthenticationResources,
  LOCAL_CALLBACK_ORIGIN,
  ROBOT_SCOPE,
} from './auth.js';
import { lambdaTelemetryOptions } from './lambda-telemetry.js';
import { executionLimitEnvironment, type PrivateLimits } from './private-limits.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DRAFT_TABLE_NAME = 'prompt-runner-game-drafts';
export const DRAFT_LAMBDA_NAME = 'prompt-runner-game-draft-api';
export const DRAFT_LAMBDA_ROLE_NAME = 'prompt-runner-game-draft-api-execution-us-east-1';
export const DRAFT_LOG_GROUP_NAME = `/aws/lambda/${DRAFT_LAMBDA_NAME}`;
export const SIGNUP_TRIGGER_LAMBDA_NAME = 'prompt-runner-game-signup-marker';
export const SIGNUP_TRIGGER_LAMBDA_ROLE_NAME =
  'prompt-runner-game-signup-marker-execution-us-east-1';
export const SIGNUP_TRIGGER_LOG_GROUP_NAME = `/aws/lambda/${SIGNUP_TRIGGER_LAMBDA_NAME}`;
export const STARTER_LAMBDA_NAME = 'prompt-runner-game-attempt-starter';
export const LOCAL_API_ORIGIN = LOCAL_CALLBACK_ORIGIN.slice(0, -1);

export interface RobotResourcesProps {
  readonly authentication: AuthenticationResources;
  /** Origin without a trailing slash, used for the API CORS allow list. */
  readonly productionWebOrigin: string;
  readonly limits: Pick<
    PrivateLimits,
    'savedRobots' | 'activeGlobal' | 'dailyGlobalUsd' | 'dailyUserUsd' | 'rates' | 'apiThrottle'
  >;
}

export interface RobotResources {
  readonly draftTable: dynamodb.Table;
  readonly draftFunction: lambda.Function;
  readonly draftExecutionRole: iam.Role;
  readonly signupTriggerFunction: lambda.Function;
  readonly signupTriggerExecutionRole: iam.Role;
  readonly api: apigatewayv2.HttpApi;
  readonly apiBaseUrl: string;
}

/**
 * Resources for the authenticated robot API. The API is intentionally kept in one
 * construct so its Lambda, data access, authorizer, routes, and CORS policy
 * stay reviewable together.
 */
export function createRobotResources(scope: Construct, props: RobotResourcesProps): RobotResources {
  const draftTable = new dynamodb.Table(scope, 'DraftTable', {
    tableName: DRAFT_TABLE_NAME,
    partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const executionRole = new iam.Role(scope, 'DraftApiExecutionRole', {
    roleName: DRAFT_LAMBDA_ROLE_NAME,
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    description: 'Runtime role for the prompt-runner-game draft API.',
  });
  executionRole.addToPolicy(
    new iam.PolicyStatement({
      sid: 'DraftTableReadWrite',
      actions: [
        'dynamodb:GetItem',
        'dynamodb:ConditionCheckItem',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'dynamodb:Query',
        'dynamodb:DeleteItem',
      ],
      resources: [draftTable.tableArn],
    }),
  );

  const signupTriggerExecutionRole = new iam.Role(scope, 'SignupTriggerExecutionRole', {
    roleName: SIGNUP_TRIGGER_LAMBDA_ROLE_NAME,
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    description: 'Runtime role for the Cognito signup confirmation marker.',
  });
  signupTriggerExecutionRole.addToPolicy(
    new iam.PolicyStatement({
      sid: 'WriteSignupMarker',
      actions: ['dynamodb:PutItem'],
      resources: [draftTable.tableArn],
    }),
  );
  const signupTriggerLogGroup = new logs.LogGroup(scope, 'SignupTriggerLogGroup', {
    logGroupName: SIGNUP_TRIGGER_LOG_GROUP_NAME,
    retention: logs.RetentionDays.ONE_MONTH,
  });
  signupTriggerExecutionRole.addToPolicy(
    new iam.PolicyStatement({
      sid: 'WriteSignupTriggerLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`${signupTriggerLogGroup.logGroupArn}:*`],
    }),
  );
  const signupTriggerFunction = new lambda.Function(scope, 'SignupTriggerFunction', {
    functionName: SIGNUP_TRIGGER_LAMBDA_NAME,
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: lambda.Code.fromAsset(path.resolve(__dirname, '../../apps/api/dist-signup-trigger')),
    role: signupTriggerExecutionRole,
    environment: { DRAFT_TABLE_NAME: draftTable.tableName },
    timeout: cdk.Duration.seconds(5),
    logGroup: signupTriggerLogGroup,
  });
  const signupTriggerPermission = new lambda.CfnPermission(
    scope,
    'SignupTriggerCognitoPermission',
    {
      action: 'lambda:InvokeFunction',
      functionName: signupTriggerFunction.functionName,
      principal: 'cognito-idp.amazonaws.com',
      sourceArn: cdk.Stack.of(scope).formatArn({
        service: 'cognito-idp',
        resource: 'userpool',
        resourceName: APPLICATION_USER_POOL_ID,
      }),
    },
  );
  signupTriggerPermission.node.addDependency(signupTriggerFunction);
  // The trigger is attached after the function exists so the Lambda has no
  // environment reference back to the pool/client and CloudFormation has no
  // pool -> function -> client cycle. The resource-based permission limits
  // invocation to this pool; the marker retains event source IDs and the API
  // matches them against the verified JWT issuer/client before claiming.
  props.authentication.userPool.addPropertyOverride(
    'LambdaConfig.PostConfirmation',
    signupTriggerFunction.functionArn,
  );
  props.authentication.userPool.node.addDependency(signupTriggerPermission);

  const logGroup = new logs.LogGroup(scope, 'DraftApiLogGroup', {
    logGroupName: DRAFT_LOG_GROUP_NAME,
    retention: logs.RetentionDays.ONE_MONTH,
  });
  executionRole.addToPolicy(
    new iam.PolicyStatement({
      sid: 'WriteDraftApiLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`${logGroup.logGroupArn}:*`],
    }),
  );

  const draftFunction = new lambda.Function(scope, 'DraftApiFunction', {
    functionName: DRAFT_LAMBDA_NAME,
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: lambda.Code.fromAsset(path.resolve(__dirname, '../../apps/api/dist')),
    role: executionRole,
    ...lambdaTelemetryOptions(scope, 'DraftApiTelemetryLayer', {
      DRAFT_TABLE_NAME: draftTable.tableName,
      COGNITO_CLIENT_ID: props.authentication.userPoolClient.ref,
      COGNITO_USERINFO_URL: `${props.authentication.config.domain}/oauth2/userInfo`,
      STARTER_FUNCTION_NAME: STARTER_LAMBDA_NAME,
      SAVED_ROBOTS_LIMIT: props.limits.savedRobots,
      ...executionLimitEnvironment(props.limits),
    }),
    timeout: cdk.Duration.seconds(15),
    logGroup,
  });

  const api = new apigatewayv2.HttpApi(scope, 'DraftApi', {
    apiName: DRAFT_LAMBDA_NAME,
    createDefaultStage: false,
    corsPreflight: {
      allowOrigins: [props.productionWebOrigin, LOCAL_API_ORIGIN],
      allowMethods: [
        apigatewayv2.CorsHttpMethod.GET,
        apigatewayv2.CorsHttpMethod.PUT,
        apigatewayv2.CorsHttpMethod.POST,
        apigatewayv2.CorsHttpMethod.DELETE,
        apigatewayv2.CorsHttpMethod.OPTIONS,
      ],
      allowHeaders: ['Authorization', 'Content-Type'],
      allowCredentials: false,
    },
  });
  const throttle = props.limits.apiThrottle;
  const stage = api.addStage('DefaultStage', {
    stageName: '$default',
    autoDeploy: true,
    throttle: { rateLimit: throttle.rate, burstLimit: throttle.burst },
  });
  const stageResource = stage.node.defaultChild as apigatewayv2.CfnStage;
  stageResource.addResourceDependency(
    draftFunction.node.defaultChild as lambda.CfnFunction,
    'Apply API stage changes only after the updated request handler is deployed.',
  );
  const addRoutes = (options: Parameters<typeof api.addRoutes>[0]): void => {
    for (const route of api.addRoutes(options)) {
      stageResource.addResourceDependency(
        route.node.defaultChild as apigatewayv2.CfnRoute,
        'Apply API stage route settings only after the referenced route exists.',
      );
    }
  };
  const routeThrottle = (rateLimit: number, burstLimit: number) => ({
    ThrottlingRateLimit: rateLimit,
    ThrottlingBurstLimit: burstLimit,
  });
  stageResource.addPropertyOverride('RouteSettings', {
    'PUT /draft': routeThrottle(throttle.draftRate, throttle.draftBurst),
    'PUT /robots/{uuid}': routeThrottle(throttle.writeRate, throttle.writeBurst),
    'DELETE /robots/{uuid}': routeThrottle(throttle.writeRate, throttle.writeBurst),
    'PUT /animation-preference': routeThrottle(throttle.writeRate, throttle.writeBurst),
    'POST /attempts': routeThrottle(throttle.attemptRate, throttle.attemptBurst),
    'POST /attempts/{attemptId}/start': routeThrottle(throttle.attemptRate, throttle.attemptBurst),
    'POST /attempts/{attemptId}/presentation-complete': routeThrottle(
      throttle.attemptRate,
      throttle.attemptBurst,
    ),
    'POST /attempts/{attemptId}/cancel': routeThrottle(throttle.cancelRate, throttle.cancelBurst),
    'POST /analytics/signup-claim': routeThrottle(throttle.writeRate, throttle.writeBurst),
  });
  const authorizer = new authorizers.HttpJwtAuthorizer(
    'DraftJwtAuthorizer',
    props.authentication.config.issuer,
    {
      authorizerName: 'prompt-runner-game-draft-jwt',
      jwtAudience: [props.authentication.userPoolClient.ref],
    },
  );
  const integration = new integrations.HttpLambdaIntegration('DraftApiIntegration', draftFunction);
  addRoutes({
    path: '/draft',
    methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.PUT],
    integration,
    authorizer,
    authorizationScopes: [ROBOT_SCOPE],
  });

  // Attempt admission, status/history, saved configuration, replay, presentation
  // state, preference, cancellation, and quota are handled by this Lambda.
  // Keeping every route behind
  // the same JWT authorizer prevents an accidental unauthenticated recovery
  // or cancellation endpoint as the API grows.
  const authenticatedRoutes: Array<{
    readonly path: string;
    readonly methods: apigatewayv2.HttpMethod[];
  }> = [
    { path: '/analytics/signup-claim', methods: [apigatewayv2.HttpMethod.POST] },
    { path: '/robots', methods: [apigatewayv2.HttpMethod.GET] },
    {
      path: '/robots/{uuid}',
      methods: [
        apigatewayv2.HttpMethod.GET,
        apigatewayv2.HttpMethod.PUT,
        apigatewayv2.HttpMethod.DELETE,
      ],
    },
    { path: '/attempts', methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST] },
    { path: '/attempts/{attemptId}', methods: [apigatewayv2.HttpMethod.GET] },
    { path: '/attempts/{attemptId}/start', methods: [apigatewayv2.HttpMethod.POST] },
    { path: '/attempts/{attemptId}/cancel', methods: [apigatewayv2.HttpMethod.POST] },
    { path: '/attempts/{attemptId}/replay', methods: [apigatewayv2.HttpMethod.GET] },
    { path: '/attempts/{attemptId}/configuration', methods: [apigatewayv2.HttpMethod.GET] },
    { path: '/attempts/{attemptId}/decisions', methods: [apigatewayv2.HttpMethod.GET] },
    {
      path: '/attempts/{attemptId}/presentation-complete',
      methods: [apigatewayv2.HttpMethod.POST],
    },
    { path: '/attempt-requests/{requestKey}', methods: [apigatewayv2.HttpMethod.GET] },
    {
      path: '/animation-preference',
      methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.PUT],
    },
    { path: '/quota', methods: [apigatewayv2.HttpMethod.GET] },
  ];
  for (const route of authenticatedRoutes) {
    addRoutes({
      path: route.path,
      methods: route.methods,
      integration,
      authorizer,
      authorizationScopes: [ROBOT_SCOPE],
    });
  }

  return {
    draftTable,
    draftFunction,
    draftExecutionRole: executionRole,
    signupTriggerFunction,
    signupTriggerExecutionRole,
    api,
    apiBaseUrl: api.apiEndpoint,
  };
}
