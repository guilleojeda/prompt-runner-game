import * as cdk from 'aws-cdk-lib';
import { aws_iam as iam } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  APPLICATION_ACCOUNT,
  APPLICATION_REGION,
  ASSET_DEPLOYMENT_ROLE_NAME,
  GITHUB_DEPLOY_ROLE_NAME,
  WEBSITE_DEPLOYMENT_LOG_GROUP_NAME,
  websiteBucketNameFor,
} from './stack.js';
import {
  DRAFT_LAMBDA_NAME,
  DRAFT_LAMBDA_ROLE_NAME,
  DRAFT_LOG_GROUP_NAME,
  DRAFT_TABLE_NAME,
  SIGNUP_TRIGGER_LAMBDA_NAME,
  SIGNUP_TRIGGER_LAMBDA_ROLE_NAME,
  SIGNUP_TRIGGER_LOG_GROUP_NAME,
  STARTER_LAMBDA_NAME,
} from './robot.js';
import {
  AGENT_RUNTIME_NAME,
  AGENT_RUNTIME_ROLE_NAME,
  STARTER_LAMBDA_ROLE_NAME,
  STARTER_LOG_GROUP_NAME,
  attemptBodiesBucketNameFor,
  LOG_RETENTION_ROLE_NAME,
  LOG_RETENTION_GROUP_NAME,
} from './execution.js';
import { LIMIT_PARAMETER_PREFIX } from './private-limits.js';
import { AWS_OTEL_LAYER_ARN } from './lambda-telemetry.js';
import {
  PUBLIC_DOMAIN,
  PUBLIC_HOSTED_ZONE_ID_PARAMETER,
  PUBLIC_ROUTING_FUNCTION_NAME,
  publicHostedZoneId,
} from './domain.js';
import {
  MONITORING_ASSET_DEPLOYMENT_FUNCTION_NAME,
  MONITORING_ASSET_DEPLOYMENT_LOG_GROUP_NAME,
  MONITORING_ASSET_DEPLOYMENT_ROLE_NAME,
  MONITORING_AUTH_FUNCTION_NAME,
  MONITORING_DEPLOYMENT_CFN_POLICY_NAME,
  MONITORING_METRICS_FUNCTION_NAME,
  MONITORING_METRICS_LOG_GROUP_NAME,
  MONITORING_METRICS_ROLE_NAME,
  monitoringBucketNameFor,
} from './monitoring-constants.js';
import { APPLICATION_USER_POOL_ID } from './auth.js';

export { APPLICATION_USER_POOL_ID } from './auth.js';

export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';
export const GITHUB_MAIN_SUBJECT =
  'repo:guilleojeda@18320860/prompt-runner-game@1373331195:ref:refs/heads/main';
export const BOOTSTRAP_CFN_EXECUTION_ROLE_NAME = 'cdk-hnb659fds-cfn-exec-role';
// WAF's permission-only Cognito calls do not supply resource tags. Scope them
// to the existing retained pool in this single deployment instead.

export interface PromptRunnerAccessStackProps extends cdk.StackProps {
  /** ARN of the provider already registered in the account, when one exists. */
  readonly githubOidcProviderArn?: string;
}

/** One-time access setup; deploy this stack with operator credentials before main can deploy hosting. */
export class PromptRunnerAccessStack extends cdk.Stack {
  public readonly githubActionsRole: iam.Role;

  public constructor(scope: Construct, id: string, props: PromptRunnerAccessStackProps = {}) {
    super(scope, id, {
      ...props,
      synthesizer: new cdk.BootstraplessSynthesizer(),
    });

    const account = props.env?.account ?? APPLICATION_ACCOUNT;
    const region = props.env?.region ?? APPLICATION_REGION;
    let githubProviderArn: string;
    if (props.githubOidcProviderArn) {
      githubProviderArn = props.githubOidcProviderArn;
    } else {
      const githubProvider = new iam.CfnOIDCProvider(this, 'GitHubOidcProvider', {
        url: GITHUB_OIDC_URL,
        clientIdList: [GITHUB_OIDC_AUDIENCE],
        thumbprintList: ['6938fd4d98bab03faadb97b34396831e3780aea1'],
      });
      githubProviderArn = githubProvider.ref;
    }

    const assetDeploymentRole = new iam.Role(this, 'AssetDeploymentRole', {
      roleName: ASSET_DEPLOYMENT_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Fixed phase 0 role for the CDK frontend asset deployment helper.',
    });
    const websiteBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::${websiteBucketNameFor(account)}`;
    const monitoringBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::${monitoringBucketNameFor(account, region)}`;
    const bootstrapAssetsBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::cdk-hnb659fds-assets-${account}-${region}`;
    const cognitoUserPoolArn = `arn:${cdk.Aws.PARTITION}:cognito-idp:${region}:${account}:userpool/*`;
    const identityProtectionPoolArn = `arn:${cdk.Aws.PARTITION}:cognito-idp:${region}:${account}:userpool/${APPLICATION_USER_POOL_ID}`;

    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadCdkAssets',
        actions: ['s3:GetObject'],
        resources: [`${bootstrapAssetsBucketArn}/*`],
      }),
    );

    const monitoringAssetDeploymentRole = new iam.Role(this, 'MonitoringAssetDeploymentRole', {
      roleName: MONITORING_ASSET_DEPLOYMENT_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Fixed role for publishing private monitoring dashboard assets.',
    });
    monitoringAssetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadCdkAssets',
        actions: ['s3:GetObject'],
        resources: [`${bootstrapAssetsBucketArn}/*`],
      }),
    );
    monitoringAssetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishMonitoringBucket',
        actions: ['s3:GetBucketLocation', 's3:ListBucket'],
        resources: [monitoringBucketArn],
      }),
    );
    monitoringAssetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishMonitoringObjects',
        actions: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
        resources: [`${monitoringBucketArn}/*`],
      }),
    );
    monitoringAssetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvalidateMonitoringDistribution',
        actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
        resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:distribution/*`],
        conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
      }),
    );
    monitoringAssetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteMonitoringDeploymentLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [
          `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${MONITORING_ASSET_DEPLOYMENT_LOG_GROUP_NAME}:*`,
        ],
      }),
    );
    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishWebsiteAssets',
        actions: ['s3:GetBucketLocation', 's3:ListBucket'],
        resources: [websiteBucketArn],
      }),
    );
    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishWebsiteObjects',
        actions: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
        resources: [`${websiteBucketArn}/*`],
      }),
    );
    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvalidateWebsite',
        actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
        resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:distribution/*`],
        conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
      }),
    );
    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CreateDeploymentLogGroup',
        actions: ['logs:CreateLogGroup'],
        resources: [
          `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:/aws/lambda/PromptRunnerHosting-*`,
        ],
      }),
    );
    assetDeploymentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteDeploymentLogEvents',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [
          `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:/aws/lambda/PromptRunnerHosting-*:*`,
        ],
      }),
    );

    const phase0CfnExecutionPolicy = new iam.ManagedPolicy(this, 'Phase0CfnExecutionPolicy', {
      managedPolicyName: 'prompt-runner-game-phase0-cfn-execution',
      // IAM ManagedPolicy.Description is Replacement; preserve the deployed value while
      // extending this same physical policy for the next CloudFormation cycle.
      description: 'Phase 0 CloudFormation execution permissions for hosting only.',
      statements: [
        new iam.PolicyStatement({
          sid: 'ReadBootstrapVersion',
          actions: ['ssm:GetParameters'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:ssm:${region}:${account}:parameter/cdk-bootstrap/hnb659fds/version`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'HostingBucket',
          actions: [
            's3:CreateBucket',
            's3:DeleteBucket',
            // CloudFormation reads the full bucket model, including unset optional settings.
            's3:Get*',
            's3:ListBucket',
            's3:ListTagsForResource',
            's3:TagResource',
            's3:UntagResource',
            's3:PutBucketPolicy',
            's3:PutBucketPublicAccessBlock',
            's3:PutBucketTagging',
            's3:PutBucketVersioning',
            's3:PutBucketOwnershipControls',
            's3:PutEncryptionConfiguration',
            's3:DeleteBucketPolicy',
          ],
          resources: [websiteBucketArn],
        }),
        new iam.PolicyStatement({
          sid: 'ReadBootstrapAssets',
          actions: ['s3:GetBucketLocation', 's3:GetObject', 's3:GetObjectVersion', 's3:ListBucket'],
          resources: [bootstrapAssetsBucketArn, `${bootstrapAssetsBucketArn}/*`],
        }),
        new iam.PolicyStatement({
          // CloudFormation cannot know the user-pool ARN until Cognito creates it.
          // The request tag narrows this account-level create permission to this app.
          sid: 'CognitoCreateUserPool',
          actions: ['cognito-idp:CreateUserPool'],
          resources: ['*'],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Application': 'prompt-runner-game',
              'aws:RequestedRegion': region,
            },
          },
        }),
        new iam.PolicyStatement({
          // ListUserPools is an account-level CloudFormation handler operation.
          sid: 'CognitoListUserPools',
          actions: ['cognito-idp:ListUserPools'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
        new iam.PolicyStatement({
          // UserPool is the only taggable Cognito resource in this phase.
          sid: 'CognitoUserPoolTagsOnCreate',
          actions: ['cognito-idp:TagResource'],
          resources: [cognitoUserPoolArn],
          conditions: {
            StringEquals: { 'aws:RequestTag/Application': 'prompt-runner-game' },
          },
        }),
        new iam.PolicyStatement({
          // These resources share the same user-pool ARN and application-tag boundary.
          sid: 'CognitoManagedResources',
          actions: [
            'cognito-idp:DescribeUserPool',
            'cognito-idp:DeleteUserPool',
            'cognito-idp:GetUserPoolMfaConfig',
            'cognito-idp:UpdateUserPool',
            'cognito-idp:ListTagsForResource',
            'cognito-idp:TagResource',
            'cognito-idp:UntagResource',
            'cognito-idp:CreateUserPoolClient',
            'cognito-idp:DescribeUserPoolClient',
            'cognito-idp:DeleteUserPoolClient',
            'cognito-idp:UpdateUserPoolClient',
            'cognito-idp:ListUserPoolClients',
            'cognito-idp:CreateUserPoolDomain',
            'cognito-idp:DeleteUserPoolDomain',
            'cognito-idp:UpdateUserPoolDomain',
            'cognito-idp:CreateManagedLoginBranding',
            'cognito-idp:DescribeManagedLoginBranding',
            'cognito-idp:DescribeManagedLoginBrandingByClient',
            'cognito-idp:DeleteManagedLoginBranding',
            'cognito-idp:UpdateManagedLoginBranding',
          ],
          resources: [cognitoUserPoolArn],
          conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
        }),
        new iam.PolicyStatement({
          // DescribeUserPoolDomain has no IAM resource type in the service authorization table.
          // Limit its required account-level read to the hosting region.
          sid: 'CognitoDescribeUserPoolDomain',
          actions: ['cognito-idp:DescribeUserPoolDomain'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontCreateDistribution',
          actions: ['cloudfront:CreateDistribution'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestTag/Application': 'prompt-runner-game' } },
        }),
        new iam.PolicyStatement({
          // This project owns the account. Initial tagging cannot require an existing resource tag.
          sid: 'TagHostingDistribution',
          actions: ['cloudfront:TagResource'],
          resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:distribution/*`],
          conditions: { StringEquals: { 'aws:RequestTag/Application': 'prompt-runner-game' } },
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontDistribution',
          actions: [
            'cloudfront:CreateInvalidation',
            'cloudfront:DeleteDistribution',
            'cloudfront:GetDistribution',
            'cloudfront:GetDistributionConfig',
            'cloudfront:GetInvalidation',
            'cloudfront:ListTagsForResource',
            'cloudfront:TagResource',
            'cloudfront:UntagResource',
            'cloudfront:UpdateDistribution',
          ],
          resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:distribution/*`],
          conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontCreateCachePolicy',
          actions: ['cloudfront:CreateCachePolicy'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontCachePolicies',
          actions: [
            'cloudfront:DeleteCachePolicy',
            'cloudfront:GetCachePolicy',
            'cloudfront:UpdateCachePolicy',
          ],
          resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:cache-policy/*`],
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontCreateOriginAccessControl',
          actions: ['cloudfront:CreateOriginAccessControl'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'CloudFrontOriginAccessControls',
          actions: [
            'cloudfront:DeleteOriginAccessControl',
            'cloudfront:GetOriginAccessControl',
            'cloudfront:UpdateOriginAccessControl',
          ],
          resources: [`arn:${cdk.Aws.PARTITION}:cloudfront::${account}:origin-access-control/*`],
        }),
        new iam.PolicyStatement({
          sid: 'DeploymentHelperFunction',
          actions: [
            'lambda:CreateFunction',
            'lambda:DeleteFunction',
            // Provider read callbacks also inspect runtime, recursion and signing settings.
            'lambda:Get*',
            'lambda:InvokeFunction',
            'lambda:ListTags',
            'lambda:PublishVersion',
            'lambda:TagResource',
            'lambda:UntagResource',
            'lambda:UpdateFunctionCode',
            'lambda:UpdateFunctionConfiguration',
          ],
          resources: [
            `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:PromptRunnerHosting-*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'ReadFixedDeploymentRole',
          actions: ['iam:GetRole'],
          resources: [assetDeploymentRole.roleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassFixedDeploymentRole',
          actions: ['iam:PassRole'],
          resources: [assetDeploymentRole.roleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'DeploymentLogs',
          actions: ['logs:CreateLogGroup', 'logs:DeleteLogGroup', 'logs:PutRetentionPolicy'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:/aws/lambda/PromptRunnerHosting-*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'DeploymentLayers',
          actions: [
            'lambda:DeleteLayerVersion',
            'lambda:GetLayerVersion',
            'lambda:PublishLayerVersion',
          ],
          resources: [
            // CloudFormation uses these logical-ID prefixes as layer names, without the stack name.
            `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:layer:WebsiteAssetsDeploymentAwsCliLayer*`,
            `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:layer:WebsiteEntryDeploymentAwsCliLayer*`,
          ],
        }),
      ],
    });

    // The deployed phase 0 policy is already close to IAM's 6,144-character
    // document limit. Keep its physical ARN and historical description intact;
    // phase 2 CloudFormation permissions live in a separately attached policy
    // on the same bootstrap execution role.
    const bootstrapExecutionRole = iam.Role.fromRoleName(
      this,
      'BootstrapCfnExecutionRole',
      `${BOOTSTRAP_CFN_EXECUTION_ROLE_NAME}-${account}-${region}`,
      { mutable: false },
    );
    const monitoringAuthFunctionArn = `arn:${cdk.Aws.PARTITION}:cloudfront::${account}:function/${MONITORING_AUTH_FUNCTION_NAME}`;
    const monitoringMetricsFunctionArn = `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:${MONITORING_METRICS_FUNCTION_NAME}`;
    const monitoringMetricsRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${MONITORING_METRICS_ROLE_NAME}`;
    const monitoringAssetRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${MONITORING_ASSET_DEPLOYMENT_ROLE_NAME}`;
    const monitoringAssetFunctionArn = `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:${MONITORING_ASSET_DEPLOYMENT_FUNCTION_NAME}`;
    const monitoringMetricsLogGroupArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${MONITORING_METRICS_LOG_GROUP_NAME}`;
    const monitoringAssetLogGroupArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${MONITORING_ASSET_DEPLOYMENT_LOG_GROUP_NAME}`;

    new iam.ManagedPolicy(this, 'MonitoringCfnExecutionPolicy', {
      managedPolicyName: MONITORING_DEPLOYMENT_CFN_POLICY_NAME,
      description: 'Bounded CloudFormation permissions for the private monitoring dashboard.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'MonitoringBucketLifecycle',
          actions: [
            's3:CreateBucket',
            's3:DeleteBucket',
            // CloudFormation reads optional bucket settings even when the template leaves them unset.
            's3:GetBucketAcl',
            's3:GetAccelerateConfiguration',
            's3:GetAnalyticsConfiguration',
            's3:GetBucketAbac',
            's3:GetBucketCORS',
            's3:GetBucketLocation',
            's3:GetBucketLogging',
            's3:GetBucketMetadataTableConfiguration',
            's3:GetBucketNotification',
            's3:GetBucketObjectLockConfiguration',
            's3:GetBucketOwnershipControls',
            's3:GetBucketPolicy',
            's3:GetBucketPolicyStatus',
            's3:GetBucketPublicAccessBlock',
            's3:GetBucketRequestPayment',
            's3:GetBucketTagging',
            's3:GetBucketVersioning',
            's3:GetBucketWebsite',
            's3:GetEncryptionConfiguration',
            's3:GetIntelligentTieringConfiguration',
            's3:GetInventoryConfiguration',
            's3:GetLifecycleConfiguration',
            's3:GetMetricsConfiguration',
            's3:GetReplicationConfiguration',
            's3:ListBucket',
            's3:ListTagsForResource',
            // CloudFormation's current S3 bucket tag provider uses these APIs by default.
            's3:TagResource',
            's3:UntagResource',
            's3:PutBucketOwnershipControls',
            's3:PutBucketPolicy',
            's3:PutBucketPublicAccessBlock',
            's3:PutBucketTagging',
            's3:PutBucketVersioning',
            's3:PutEncryptionConfiguration',
            's3:DeleteBucketPolicy',
          ],
          resources: [monitoringBucketArn],
        }),
        new iam.PolicyStatement({
          sid: 'MonitoringAuthenticationFunction',
          actions: [
            'cloudfront:CreateFunction',
            'cloudfront:DeleteFunction',
            'cloudfront:DescribeFunction',
            'cloudfront:GetFunction',
            'cloudfront:ListTagsForResource',
            'cloudfront:PublishFunction',
            'cloudfront:TagResource',
            'cloudfront:UntagResource',
            'cloudfront:UpdateFunction',
          ],
          resources: [monitoringAuthFunctionArn],
        }),
        new iam.PolicyStatement({
          sid: 'MonitoringMetricsFunctionLifecycle',
          actions: [
            'lambda:AddPermission',
            'lambda:CreateFunction',
            'lambda:DeleteFunction',
            // CloudFormation also reads optional recursion and signing configuration.
            'lambda:GetFunction',
            'lambda:GetFunctionCodeSigningConfig',
            'lambda:GetFunctionConcurrency',
            'lambda:GetFunctionConfiguration',
            'lambda:GetPolicy',
            'lambda:GetFunctionRecursionConfig',
            'lambda:GetRuntimeManagementConfig',
            'lambda:ListTags',
            'lambda:RemovePermission',
            'lambda:TagResource',
            'lambda:UntagResource',
            'lambda:UpdateFunctionCode',
            'lambda:UpdateFunctionConfiguration',
          ],
          resources: [monitoringMetricsFunctionArn],
        }),
        new iam.PolicyStatement({
          sid: 'MonitoringFunctionUrlLifecycle',
          actions: [
            'lambda:CreateFunctionUrlConfig',
            'lambda:DeleteFunctionUrlConfig',
            'lambda:GetFunctionUrlConfig',
            'lambda:UpdateFunctionUrlConfig',
          ],
          resources: [monitoringMetricsFunctionArn],
        }),
        new iam.PolicyStatement({
          sid: 'MonitoringMetricsRoleLifecycle',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:DeleteRolePolicy',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [monitoringMetricsRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassMonitoringMetricsRole',
          actions: ['iam:PassRole'],
          resources: [monitoringMetricsRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'ReadMonitoringAssetPublisherRole',
          actions: ['iam:GetRole'],
          resources: [monitoringAssetRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassMonitoringAssetPublisherRole',
          actions: ['iam:PassRole'],
          resources: [monitoringAssetRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        // CloudFormation CreateLogGroup-with-Tags also checks TagResource on the suffixed ARN.
        new iam.PolicyStatement({
          sid: 'MonitoringMetricsLogGroupLifecycle',
          actions: [
            'logs:CreateLogGroup',
            'logs:DeleteLogGroup',
            'logs:DeleteRetentionPolicy',
            'logs:GetDataProtectionPolicy',
            'logs:PutRetentionPolicy',
            'logs:TagResource',
          ],
          resources: [`${monitoringMetricsLogGroupArn}:*`],
        }),
        // Direct CloudWatch Logs tagging APIs require the exact ARN without :*.
        new iam.PolicyStatement({
          sid: 'MonitoringMetricsLogGroupTags',
          actions: ['logs:ListTagsForResource', 'logs:TagResource', 'logs:UntagResource'],
          resources: [monitoringMetricsLogGroupArn],
        }),
        new iam.PolicyStatement({
          sid: 'MonitoringAssetDeploymentFunction',
          actions: [
            'lambda:CreateFunction',
            'lambda:DeleteFunction',
            // CloudFormation also reads optional recursion and signing configuration.
            'lambda:GetFunction',
            'lambda:GetFunctionCodeSigningConfig',
            'lambda:GetFunctionConcurrency',
            'lambda:GetFunctionConfiguration',
            'lambda:GetFunctionRecursionConfig',
            'lambda:GetRuntimeManagementConfig',
            'lambda:InvokeFunction',
            'lambda:ListTags',
            'lambda:PublishVersion',
            'lambda:TagResource',
            'lambda:UntagResource',
            'lambda:UpdateFunctionCode',
            'lambda:UpdateFunctionConfiguration',
          ],
          resources: [monitoringAssetFunctionArn],
        }),
        // CloudFormation CreateLogGroup-with-Tags also checks TagResource on the suffixed ARN.
        new iam.PolicyStatement({
          sid: 'MonitoringAssetDeploymentLogGroupLifecycle',
          actions: [
            'logs:CreateLogGroup',
            'logs:DeleteLogGroup',
            'logs:DeleteRetentionPolicy',
            'logs:GetDataProtectionPolicy',
            'logs:PutRetentionPolicy',
            'logs:TagResource',
          ],
          resources: [`${monitoringAssetLogGroupArn}:*`],
        }),
        // Direct CloudWatch Logs tagging APIs require the exact ARN without :*.
        new iam.PolicyStatement({
          sid: 'MonitoringAssetDeploymentLogGroupTags',
          actions: ['logs:ListTagsForResource', 'logs:TagResource', 'logs:UntagResource'],
          resources: [monitoringAssetLogGroupArn],
        }),
      ],
    });

    const apiGatewayArn = `arn:${cdk.Aws.PARTITION}:apigateway:${region}::/apis`;
    const apiGatewayApiArn = `${apiGatewayArn}/*`;
    const apiGatewayStagesCollectionArn = `${apiGatewayArn}/*/stages`;
    const apiGatewayStageArn = `${apiGatewayArn}/*/stages/*`;
    const apiGatewayRoutesCollectionArn = `${apiGatewayArn}/*/routes`;
    const apiGatewayRouteArn = `${apiGatewayArn}/*/routes/*`;
    const apiGatewayIntegrationsCollectionArn = `${apiGatewayArn}/*/integrations`;
    const apiGatewayIntegrationArn = `${apiGatewayArn}/*/integrations/*`;
    const apiGatewayAuthorizersCollectionArn = `${apiGatewayArn}/*/authorizers`;
    const apiGatewayAuthorizerArn = `${apiGatewayArn}/*/authorizers/*`;
    const draftTableArn = `arn:${cdk.Aws.PARTITION}:dynamodb:${region}:${account}:table/${DRAFT_TABLE_NAME}`;
    const draftFunctionArn = `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:${DRAFT_LAMBDA_NAME}`;
    const draftFunctionVersionArn = `${draftFunctionArn}:*`;
    const draftRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${DRAFT_LAMBDA_ROLE_NAME}`;
    const draftLogGroupArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${DRAFT_LOG_GROUP_NAME}`;
    const draftLogGroupWithStreamsArn = `${draftLogGroupArn}:*`;
    const signupTriggerFunctionArn = `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:${SIGNUP_TRIGGER_LAMBDA_NAME}`;
    const signupTriggerFunctionVersionArn = `${signupTriggerFunctionArn}:*`;
    const signupTriggerRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${SIGNUP_TRIGGER_LAMBDA_ROLE_NAME}`;
    const signupTriggerLogGroupArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${SIGNUP_TRIGGER_LOG_GROUP_NAME}`;
    const signupTriggerLogGroupWithStreamsArn = `${signupTriggerLogGroupArn}:*`;

    new iam.ManagedPolicy(this, 'RobotCfnExecutionPolicy', {
      managedPolicyName: 'prompt-runner-game-robot-cfn-execution',
      description: 'CloudFormation permissions for the prompt-runner-game robot API.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'ReadPinnedLambdaTelemetryLayer',
          actions: ['lambda:GetLayerVersion'],
          resources: [AWS_OTEL_LAYER_ARN],
        }),
        new iam.PolicyStatement({
          sid: 'DraftTableLifecycle',
          actions: [
            'dynamodb:CreateTable',
            'dynamodb:DeleteTable',
            'dynamodb:DescribeContinuousBackups',
            'dynamodb:DescribeContributorInsights',
            'dynamodb:DescribeKinesisStreamingDestination',
            'dynamodb:DescribeTable',
            'dynamodb:DescribeTimeToLive',
            'dynamodb:GetResourcePolicy',
            'dynamodb:ListTagsOfResource',
            'dynamodb:TagResource',
            'dynamodb:UntagResource',
            'dynamodb:UpdateTable',
          ],
          resources: [draftTableArn],
        }),
        new iam.PolicyStatement({
          sid: 'DraftFunctionLifecycle',
          actions: [
            'lambda:AddPermission',
            'lambda:CreateFunction',
            'lambda:DeleteFunction',
            // The CloudFormation Lambda read handler inspects optional runtime,
            // recursion, code-signing, and concurrency settings as well.
            'lambda:Get*',
            'lambda:ListTags',
            'lambda:RemovePermission',
            'lambda:TagResource',
            'lambda:UntagResource',
            'lambda:UpdateFunctionCode',
            'lambda:UpdateFunctionConfiguration',
          ],
          resources: [
            draftFunctionArn,
            draftFunctionVersionArn,
            signupTriggerFunctionArn,
            signupTriggerFunctionVersionArn,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'DraftLambdaRoleLifecycle',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:DeleteRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [draftRoleArn, signupTriggerRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassDraftLambdaRole',
          actions: ['iam:PassRole'],
          resources: [draftRoleArn, signupTriggerRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'DraftApiLogs',
          actions: [
            'logs:CreateLogGroup',
            'logs:DeleteLogGroup',
            'logs:DeleteRetentionPolicy',
            'logs:PutRetentionPolicy',
          ],
          resources: [draftLogGroupWithStreamsArn, signupTriggerLogGroupWithStreamsArn],
        }),
        new iam.PolicyStatement({
          sid: 'TagDraftApiLogGroup',
          actions: ['logs:TagResource', 'logs:UntagResource'],
          resources: [draftLogGroupArn, signupTriggerLogGroupArn],
        }),
        new iam.PolicyStatement({
          // These CloudWatch Logs reads do not support a resource ARN.
          // Keep them account-level but limited to the deployment region.
          sid: 'ReadDraftApiLogGroups',
          actions: [
            'logs:DescribeLogGroups',
            'logs:DescribeIndexPolicies',
            'logs:DescribeResourcePolicies',
          ],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
        new iam.PolicyStatement({
          sid: 'ReadDraftApiLogGroupDetails',
          actions: ['logs:GetDataProtectionPolicy'],
          resources: [draftLogGroupWithStreamsArn, signupTriggerLogGroupWithStreamsArn],
        }),
        new iam.PolicyStatement({
          sid: 'ListDraftApiLogGroupTags',
          actions: ['logs:ListTagsForResource'],
          resources: [draftLogGroupArn, signupTriggerLogGroupArn],
        }),
        new iam.PolicyStatement({
          sid: 'DraftHttpApi',
          actions: [
            'apigateway:DELETE',
            'apigateway:GET',
            'apigateway:PATCH',
            'apigateway:POST',
            'apigateway:PUT',
          ],
          resources: [
            apiGatewayArn,
            apiGatewayApiArn,
            apiGatewayStagesCollectionArn,
            apiGatewayStageArn,
            apiGatewayRoutesCollectionArn,
            apiGatewayRouteArn,
            apiGatewayIntegrationsCollectionArn,
            apiGatewayIntegrationArn,
            apiGatewayAuthorizersCollectionArn,
            apiGatewayAuthorizerArn,
          ],
        }),
        new iam.PolicyStatement({
          // The CloudFormation Stage handler uses the API Gateway v2 tagging
          // operations directly on create/update. Keep those permissions on
          // this API's stage collection and stage resources only.
          sid: 'TagDraftApiStages',
          actions: ['apigateway:TagResource', 'apigateway:UntagResource'],
          resources: [apiGatewayStagesCollectionArn, apiGatewayStageArn],
        }),
        new iam.PolicyStatement({
          sid: 'CognitoRobotResourceServer',
          actions: [
            'cognito-idp:CreateResourceServer',
            'cognito-idp:DeleteResourceServer',
            'cognito-idp:DescribeResourceServer',
            'cognito-idp:ListResourceServers',
            'cognito-idp:UpdateResourceServer',
          ],
          resources: [cognitoUserPoolArn],
          conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
        }),
      ],
    });

    // Keep phase 0's physical policy (and its historical description) stable:
    // it is already attached to the bootstrap role and close to IAM's inline
    // document limit. Phase 3 resources use a separate policy so adding the
    // Runtime, starter, and retained body bucket cannot force that policy to
    // be replaced.
    const attemptBodiesBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::${attemptBodiesBucketNameFor(account, region)}`;
    const starterFunctionArn = `arn:${cdk.Aws.PARTITION}:lambda:${region}:${account}:function:${STARTER_LAMBDA_NAME}`;
    const starterFunctionVersionArn = `${starterFunctionArn}:*`;
    const starterRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${STARTER_LAMBDA_ROLE_NAME}`;
    const starterLogGroupArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${STARTER_LOG_GROUP_NAME}`;
    const runtimeRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${AGENT_RUNTIME_ROLE_NAME}`;
    const runtimeArn = `arn:${cdk.Aws.PARTITION}:bedrock-agentcore:${region}:${account}:runtime/${AGENT_RUNTIME_NAME}-*`;
    const runtimeAnyArn = `arn:${cdk.Aws.PARTITION}:bedrock-agentcore:${region}:${account}:runtime/*`;
    const runtimeEndpointArn = `${runtimeArn}/runtime-endpoint/*`;
    const workloadIdentityDirectoryArn = `arn:${cdk.Aws.PARTITION}:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`;
    const workloadIdentityAnyArn = `${workloadIdentityDirectoryArn}/workload-identity/*`;
    const workloadIdentityArn = `${workloadIdentityDirectoryArn}/workload-identity/${AGENT_RUNTIME_NAME}-*`;
    const runtimeAssetBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::cdk-hnb659fds-assets-${account}-${region}`;
    const runtimeIdentityServiceLinkedRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/aws-service-role/runtime-identity.bedrock-agentcore.amazonaws.com/AWSServiceRoleForBedrockAgentCoreRuntimeIdentity`;

    new iam.ManagedPolicy(this, 'Phase3CfnExecutionPolicy', {
      managedPolicyName: 'prompt-runner-game-phase3-cfn-execution',
      description: 'CloudFormation permissions for phase 3 attempt execution resources.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'AttemptBodiesBucketLifecycle',
          actions: [
            's3:CreateBucket',
            's3:DeleteBucket',
            's3:Get*',
            's3:ListBucket',
            's3:ListTagsForResource',
            's3:TagResource',
            's3:UntagResource',
            's3:DeleteBucketPolicy',
            's3:PutBucketPolicy',
            's3:PutBucketPublicAccessBlock',
            's3:PutBucketTagging',
            's3:DeleteBucketTagging',
            's3:PutBucketOwnershipControls',
            's3:PutEncryptionConfiguration',
            's3:PutBucketVersioning',
          ],
          resources: [attemptBodiesBucketArn],
        }),
        new iam.PolicyStatement({
          sid: 'StarterFunctionLifecycle',
          actions: [
            'lambda:AddPermission',
            'lambda:CreateFunction',
            'lambda:DeleteFunction',
            'lambda:Get*',
            'lambda:ListTags',
            'lambda:DeleteFunctionEventInvokeConfig',
            'lambda:PublishVersion',
            'lambda:PutFunctionEventInvokeConfig',
            'lambda:RemovePermission',
            'lambda:TagResource',
            'lambda:UntagResource',
            'lambda:UpdateFunctionEventInvokeConfig',
            'lambda:UpdateFunctionCode',
            'lambda:UpdateFunctionConfiguration',
          ],
          resources: [starterFunctionArn, starterFunctionVersionArn],
        }),
        new iam.PolicyStatement({
          sid: 'StarterLambdaRoleLifecycle',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:DeleteRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [starterRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassStarterLambdaRole',
          actions: ['iam:PassRole'],
          resources: [starterRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'StarterLogs',
          actions: [
            'logs:CreateLogGroup',
            'logs:DeleteLogGroup',
            'logs:DeleteRetentionPolicy',
            'logs:PutRetentionPolicy',
            'logs:TagResource',
            'logs:UntagResource',
          ],
          resources: [starterLogGroupArn, `${starterLogGroupArn}:*`],
        }),
        new iam.PolicyStatement({
          sid: 'ReadStarterLogGroupDetails',
          actions: ['logs:GetDataProtectionPolicy'],
          resources: [`${starterLogGroupArn}:*`],
        }),
        new iam.PolicyStatement({
          sid: 'ListStarterLogGroupTags',
          actions: ['logs:ListTagsForResource'],
          resources: [starterLogGroupArn],
        }),
        new iam.PolicyStatement({
          sid: 'RuntimeRoleLifecycle',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:DeleteRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [runtimeRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassRuntimeRole',
          actions: ['iam:PassRole'],
          resources: [runtimeRoleArn],
          conditions: {
            StringEquals: { 'iam:PassedToService': 'bedrock-agentcore.amazonaws.com' },
          },
        }),
      ],
    });

    // AgentCore's native CloudFormation provider also creates the default
    // endpoint and workload identity. Keep those provider permissions in a
    // separate policy so each customer-managed policy remains below IAM's
    // 6,144-character limit.
    new iam.ManagedPolicy(this, 'Phase3AgentCoreProviderPolicy', {
      managedPolicyName: 'prompt-runner-game-phase3-agentcore-cfn-execution',
      description: 'CloudFormation provider permissions for the phase 3 AgentCore Runtime.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'CreateAgentCoreServiceLinkedRole',
          actions: ['iam:CreateServiceLinkedRole'],
          resources: [runtimeIdentityServiceLinkedRoleArn],
          conditions: {
            StringEquals: {
              'iam:AWSServiceName': 'runtime-identity.bedrock-agentcore.amazonaws.com',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'ReadAgentRuntimeCodeAsset',
          actions: ['s3:GetObject', 's3:GetObjectVersion'],
          resources: [`${runtimeAssetBucketArn}/*`],
        }),
        new iam.PolicyStatement({
          sid: 'CreateAgentRuntime',
          actions: ['bedrock-agentcore:CreateAgentRuntime'],
          resources: ['*'],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Application': 'prompt-runner-game',
              'aws:RequestedRegion': region,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'CreateAgentRuntimeEndpointForApplication',
          actions: ['bedrock-agentcore:CreateAgentRuntimeEndpoint'],
          // The provider's create request authorizes the parent runtime as
          // runtime/* before its generated suffix is known. Keep that broad
          // resource bounded by the deployment tag and region.
          resources: [runtimeAnyArn],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Application': 'prompt-runner-game',
              'aws:RequestedRegion': region,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'CreateAgentRuntimeWorkloadIdentity',
          actions: ['bedrock-agentcore:CreateWorkloadIdentity'],
          resources: [workloadIdentityDirectoryArn, workloadIdentityAnyArn],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Application': 'prompt-runner-game',
              'aws:RequestedRegion': region,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'ProvisionAgentRuntimeDependencies',
          actions: [
            'bedrock-agentcore:GetAgentRuntime',
            'bedrock-agentcore:GetAgentRuntimeEndpoint',
          ],
          resources: [runtimeArn, runtimeEndpointArn],
        }),
        new iam.PolicyStatement({
          sid: 'TagAgentRuntimeOnCreate',
          actions: ['bedrock-agentcore:TagResource'],
          // Runtime and its generated workload identity authorize tags before
          // assigning their IDs; both requests carry the application tag.
          resources: [runtimeAnyArn, workloadIdentityDirectoryArn, workloadIdentityAnyArn],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Application': 'prompt-runner-game',
              'aws:RequestedRegion': region,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'TagAgentRuntimeDependencies',
          actions: ['bedrock-agentcore:TagResource'],
          // Endpoint and workload-identity tags are created by the Runtime
          // provider, so their request may not repeat the Runtime tag set.
          resources: [runtimeEndpointArn, workloadIdentityArn],
        }),
        new iam.PolicyStatement({
          sid: 'ListAgentRuntimeResources',
          actions: [
            'bedrock-agentcore:ListAgentRuntimes',
            'bedrock-agentcore:ListAgentRuntimeEndpoints',
          ],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
        new iam.PolicyStatement({
          sid: 'AgentRuntimeLifecycle',
          actions: [
            'bedrock-agentcore:DeleteAgentRuntime',
            'bedrock-agentcore:GetAgentRuntime',
            'bedrock-agentcore:ListTagsForResource',
            'bedrock-agentcore:TagResource',
            'bedrock-agentcore:UntagResource',
            'bedrock-agentcore:UpdateAgentRuntime',
          ],
          resources: [runtimeArn],
          conditions: { StringEquals: { 'aws:ResourceTag/Application': 'prompt-runner-game' } },
        }),
        new iam.PolicyStatement({
          sid: 'AgentRuntimeEndpointLifecycle',
          actions: [
            'bedrock-agentcore:DeleteAgentRuntimeEndpoint',
            'bedrock-agentcore:GetAgentRuntimeEndpoint',
            'bedrock-agentcore:UpdateAgentRuntimeEndpoint',
          ],
          resources: [runtimeArn, runtimeEndpointArn],
        }),
        new iam.PolicyStatement({
          sid: 'AgentRuntimeWorkloadIdentityLifecycle',
          actions: ['bedrock-agentcore:DeleteWorkloadIdentity'],
          resources: [workloadIdentityArn, workloadIdentityDirectoryArn],
        }),
      ],
    });

    const identityAclArn = `arn:${cdk.Aws.PARTITION}:wafv2:${region}:${account}:regional/webacl/prompt-runner-game-identity-origin-rate-limit/*`;
    const retentionRoleArn = `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${LOG_RETENTION_ROLE_NAME}`;
    const retentionLogArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${LOG_RETENTION_GROUP_NAME}`;
    const deploymentLogArn = `arn:${cdk.Aws.PARTITION}:logs:${region}:${account}:log-group:${WEBSITE_DEPLOYMENT_LOG_GROUP_NAME}`;
    new iam.ManagedPolicy(this, 'BetaOperationsCfnExecutionPolicy', {
      managedPolicyName: 'prompt-runner-game-beta-operations-cfn-execution',
      description: 'Private beta limits, budget notifications, and identity protection.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'ReadPrivateLimitParameters',
          actions: ['ssm:GetParameters'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:ssm:${region}:${account}:parameter${LIMIT_PARAMETER_PREFIX}/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'OwnBudgetNotifications',
          actions: [
            'budgets:ModifyBudget',
            'budgets:ViewBudget',
            'budgets:TagResource',
            'budgets:UntagResource',
            'budgets:ListTagsForResource',
          ],
          resources: [`arn:${cdk.Aws.PARTITION}:budgets::${account}:budget/prompt-runner-game-*`],
        }),
        new iam.PolicyStatement({
          sid: 'IdentityWebAclLifecycle',
          actions: [
            'wafv2:CreateWebACL',
            'wafv2:GetWebACL',
            'wafv2:UpdateWebACL',
            'wafv2:DeleteWebACL',
            'wafv2:TagResource',
            'wafv2:UntagResource',
            'wafv2:ListTagsForResource',
            'wafv2:ListResourcesForWebACL',
            'wafv2:AssociateWebACL',
            'wafv2:DisassociateWebACL',
            'wafv2:GetWebACLForResource',
          ],
          resources: [identityAclArn, cognitoUserPoolArn],
        }),
        new iam.PolicyStatement({
          sid: 'AssociateOwnIdentityPool',
          actions: [
            'cognito-idp:AssociateWebACL',
            'cognito-idp:DisassociateWebACL',
            'cognito-idp:GetWebACLForResource',
            'cognito-idp:ListResourcesForWebACL',
          ],
          resources: [identityProtectionPoolArn],
        }),
        // For an unassociated pool, WAF authorizes this discovery read against
        // the regional wildcard ARN rather than an ACL name. Cognito's
        // dependent permission above restricts the pool to its exact ARN.
        new iam.PolicyStatement({
          sid: 'ReadIdentityWebAclAssociation',
          actions: ['wafv2:GetWebACLForResource'],
          resources: [`arn:${cdk.Aws.PARTITION}:wafv2:${region}:${account}:regional/webacl/*/*`],
        }),
        // Cognito's WAF integration requires this permission-only action on
        // '*'. The dependent Cognito permission above still limits pools to
        // this application; the region condition bounds the WAF operation.
        new iam.PolicyStatement({
          sid: 'DisassociateIdentityWebAcl',
          actions: ['wafv2:DisassociateWebACL'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': region } },
        }),
        new iam.PolicyStatement({
          sid: 'RetentionHelperRoleLifecycle',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:DeleteRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [retentionRoleArn],
        }),
        new iam.PolicyStatement({
          sid: 'PassRetentionHelperRole',
          actions: ['iam:PassRole'],
          resources: [retentionRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'RetentionHelperLogs',
          actions: [
            'logs:CreateLogGroup',
            'logs:DeleteLogGroup',
            'logs:PutRetentionPolicy',
            'logs:DeleteRetentionPolicy',
            'logs:TagResource',
            'logs:UntagResource',
            'logs:ListTagsForResource',
            'logs:GetDataProtectionPolicy',
          ],
          resources: [
            retentionLogArn,
            `${retentionLogArn}:*`,
            deploymentLogArn,
            `${deploymentLogArn}:*`,
          ],
        }),
      ],
    });

    const domainZoneId = publicHostedZoneId(this);
    const domainCertificateArn = `arn:${cdk.Aws.PARTITION}:acm:${region}:${account}:certificate/*`;
    new iam.ManagedPolicy(this, 'PublicDomainCfnExecutionPolicy', {
      managedPolicyName: 'prompt-runner-game-public-domain-cfn-execution',
      description: 'Public website certificate, prepared child DNS zone, and page routing.',
      roles: [bootstrapExecutionRole],
      statements: [
        new iam.PolicyStatement({
          sid: 'ReadPublicDomainZone',
          actions: ['ssm:GetParameters'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:ssm:${region}:${account}:parameter${PUBLIC_HOSTED_ZONE_ID_PARAMETER}`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'PublicDomainDnsRecords',
          actions: [
            'route53:GetHostedZone',
            'route53:ListResourceRecordSets',
            'route53:ChangeResourceRecordSets',
          ],
          resources: [`arn:${cdk.Aws.PARTITION}:route53:::hostedzone/${domainZoneId}`],
        }),
        new iam.PolicyStatement({
          sid: 'PublicDomainDnsPropagation',
          actions: ['route53:GetChange'],
          resources: [`arn:${cdk.Aws.PARTITION}:route53:::change/*`],
        }),
        new iam.PolicyStatement({
          sid: 'RequestPublicDomainCertificate',
          actions: ['acm:RequestCertificate'],
          resources: ['*'],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': region,
            },
            'ForAllValues:StringEquals': { 'acm:DomainNames': [PUBLIC_DOMAIN] },
          },
        }),
        new iam.PolicyStatement({
          sid: 'PublicDomainCertificate',
          actions: [
            'acm:DescribeCertificate',
            'acm:ListTagsForCertificate',
            'acm:DeleteCertificate',
            'acm:AddTagsToCertificate',
            'acm:RemoveTagsFromCertificate',
          ],
          resources: [domainCertificateArn],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': region,
              'aws:ResourceTag/Application': 'prompt-runner-game',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'PublicDomainRoutingFunction',
          actions: [
            'cloudfront:CreateFunction',
            'cloudfront:DeleteFunction',
            'cloudfront:DescribeFunction',
            'cloudfront:GetFunction',
            'cloudfront:ListTagsForResource',
            'cloudfront:PublishFunction',
            'cloudfront:UpdateFunction',
          ],
          resources: [
            `arn:${cdk.Aws.PARTITION}:cloudfront::${account}:function/${PUBLIC_ROUTING_FUNCTION_NAME}`,
          ],
        }),
      ],
    });

    this.githubActionsRole = new iam.Role(this, 'GitHubActionsDeployRole', {
      roleName: GITHUB_DEPLOY_ROLE_NAME,
      assumedBy: new iam.FederatedPrincipal(
        githubProviderArn,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': GITHUB_OIDC_AUDIENCE,
            'token.actions.githubusercontent.com:sub': GITHUB_MAIN_SUBJECT,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
      description: 'Phase 0 GitHub Actions role for the prompt-runner-game main branch.',
      maxSessionDuration: cdk.Duration.hours(1),
    });

    const bootstrapRoleArn = (roleName: string) =>
      `arn:${cdk.Aws.PARTITION}:iam::${account}:role/${roleName}`;
    this.githubActionsRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AssumePhase0CdkBootstrapRoles',
        effect: iam.Effect.ALLOW,
        actions: ['sts:AssumeRole'],
        resources: [
          bootstrapRoleArn(`cdk-hnb659fds-deploy-role-${account}-${region}`),
          bootstrapRoleArn(`cdk-hnb659fds-file-publishing-role-${account}-${region}`),
        ],
      }),
    );

    new cdk.CfnOutput(this, 'GitHubActionsRoleArn', {
      description: 'OIDC role assumed by the main deployment workflow.',
      value: this.githubActionsRole.roleArn,
    });
    new cdk.CfnOutput(this, 'GitHubOidcProviderArn', {
      description: 'OIDC provider used by GitHub Actions.',
      value: githubProviderArn,
    });
    new cdk.CfnOutput(this, 'AssetDeploymentRoleArn', {
      description: 'Fixed role used by the CDK website asset deployment helper.',
      value: assetDeploymentRole.roleArn,
    });
    new cdk.CfnOutput(this, 'Phase0CfnExecutionPolicyArn', {
      description: 'Customer-managed policy to pass to CDK bootstrap for phase 0.',
      value: phase0CfnExecutionPolicy.managedPolicyArn,
    });
  }
}
