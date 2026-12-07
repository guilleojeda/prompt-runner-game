import { ConditionalCheckFailedException, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { handleRequest } from './handler.js';
import {
  SIGNUP_MARKER_MAX_AGE_MS,
  SIGNUP_MARKER_CLOCK_SKEW_MS,
  createDynamoSignupMarkerStore,
  type SignupMarkerStore,
} from './signup-claim.js';

const identity = {
  sub: 'user-a',
  token_use: 'access',
  client_id: 'client-1',
  scope: 'openid email prompt-runner/robot',
  iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_game',
};

const eventFor = (
  body: string,
  claims: Record<string, unknown> = identity,
): APIGatewayProxyEventV2 =>
  ({
    version: '2.0',
    routeKey: 'POST /analytics/signup-claim',
    rawPath: '/analytics/signup-claim',
    rawQueryString: '',
    headers: { authorization: 'Bearer access-token' },
    requestContext: {
      http: { method: 'POST', path: '/analytics/signup-claim' },
      requestId: 'request',
      authorizer: { jwt: { claims } },
    },
    body,
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2;

const responseBody = (response: { body?: string }): Record<string, unknown> =>
  JSON.parse(response.body ?? '{}') as Record<string, unknown>;

const verifiedUserInfo = vi.fn(
  async () =>
    new Response(JSON.stringify({ sub: 'user-a', email_verified: true }), { status: 200 }),
);

const dependencies = (signupMarkerStore: SignupMarkerStore) => ({
  signupMarkerStore,
  fetch: verifiedUserInfo,
  clientId: 'client-1',
  userInfoUrl: 'https://cognito.example.test/userinfo',
  now: () => 1_700_000_000_000,
});

describe('signup claim API', () => {
  it('consumes one eligible marker and never exposes identity data', async () => {
    const claim = vi.fn().mockResolvedValue(true);
    const response = await handleRequest(
      eventFor(JSON.stringify({ startedAt: 1_700_000_000_000 - 5_000 })),
      dependencies({ claim, record: vi.fn() }),
    );

    expect(response.statusCode).toBe(200);
    expect(responseBody(response)).toEqual({ eligible: true });
    expect(claim).toHaveBeenCalledWith('user-a', 1_699_999_995_000, 1_700_000_000_000, {
      userPoolId: 'us-east-1_game',
      clientId: 'client-1',
    });
    expect(JSON.stringify(responseBody(response))).not.toContain('user-a');
  });

  it('returns false for an already-consumed or unavailable marker without failing auth', async () => {
    const claim = vi.fn().mockResolvedValue(false);
    const response = await handleRequest(
      eventFor(JSON.stringify({ startedAt: 1_700_000_000_000 })),
      dependencies({ claim, record: vi.fn() }),
    );
    expect(response.statusCode).toBe(200);
    expect(responseBody(response)).toEqual({ eligible: false });
  });

  it.each([
    undefined,
    JSON.stringify({}),
    JSON.stringify({ startedAt: 1.5 }),
    JSON.stringify({ startedAt: -1 }),
    JSON.stringify({ startedAt: 1_700_000_000_000, extra: true }),
  ])('rejects invalid startedAt payload %#', async (body) => {
    const claim = vi.fn();
    const response = await handleRequest(
      eventFor(body ?? ''),
      dependencies({ claim, record: vi.fn() }),
    );
    expect(response.statusCode).toBe(400);
    expect(claim).not.toHaveBeenCalled();
  });

  it('fails open when claiming the marker has a bounded storage error', async () => {
    const claim = vi.fn().mockRejectedValue(new Error('DynamoDB unavailable'));
    const response = await handleRequest(
      eventFor(JSON.stringify({ startedAt: 1_700_000_000_000 })),
      dependencies({ claim, record: vi.fn() }),
    );
    expect(response.statusCode).toBe(200);
    expect(responseBody(response)).toEqual({ eligible: false });
  });

  it('requires the existing verified access-token boundary', async () => {
    const claim = vi.fn();
    const response = await handleRequest(
      eventFor(JSON.stringify({ startedAt: 1_700_000_000_000 }), {
        ...identity,
        token_use: 'id',
      }),
      dependencies({ claim, record: vi.fn() }),
    );
    expect(response.statusCode).toBe(403);
    expect(claim).not.toHaveBeenCalled();
  });

  it('accepts Cognito UserInfo email_verified as the string true', async () => {
    const claim = vi.fn().mockResolvedValue(false);
    const response = await handleRequest(
      eventFor(JSON.stringify({ startedAt: 1_700_000_000_000 })),
      {
        ...dependencies({ claim, record: vi.fn() }),
        fetch: vi.fn(
          async () =>
            new Response(JSON.stringify({ sub: 'user-a', email_verified: 'true' }), {
              status: 200,
            }),
        ),
      },
    );
    expect(response.statusCode).toBe(200);
    expect(responseBody(response)).toEqual({ eligible: false });
    expect(claim).toHaveBeenCalledOnce();
  });
});

describe('DynamoDB signup marker store', () => {
  it('uses a conditional update for the one-time claim', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    const now = 1_700_000_000_000;
    await expect(
      store.claim('user-a', now - 2_000, now, {
        userPoolId: 'us-east-1_game',
        clientId: 'client-1',
      }),
    ).resolves.toBe(true);
    const command = send.mock.calls[0]?.[0] as { input: Record<string, unknown> };
    expect(command.input.TableName).toBe('drafts');
    expect(command.input.UpdateExpression).toBe('SET #claimedAt = :claimedAt');
    expect(String(command.input.ConditionExpression)).toContain('attribute_not_exists(#claimedAt)');
    expect(String(command.input.ConditionExpression)).toContain('#markerAt >= :minimumMarkerAt');
    expect(command.input.ExpressionAttributeValues).toBeDefined();
  });

  it('treats a conditional race as ineligible and preserves trigger retries', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        new ConditionalCheckFailedException({ message: 'claimed', $metadata: {} }),
      )
      .mockRejectedValueOnce(
        new ConditionalCheckFailedException({ message: 'existing', $metadata: {} }),
      );
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    const now = 1_700_000_000_000;
    await expect(
      store.claim('user-a', now, now, { userPoolId: 'us-east-1_game', clientId: 'client-1' }),
    ).resolves.toBe(false);
    await expect(
      store.record('user-a', now, { userPoolId: 'us-east-1_game', clientId: 'client-1' }),
    ).resolves.toBeUndefined();
  });

  it('allows only one of concurrent claims to consume the marker', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        new ConditionalCheckFailedException({ message: 'claimed', $metadata: {} }),
      );
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    const source = { userPoolId: 'us-east-1_game', clientId: 'client-1' };
    const now = 1_700_000_000_000;
    const results = await Promise.all([
      store.claim('user-a', now, now, source),
      store.claim('user-a', now, now, source),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  it('keeps the first marker when a trigger retry sees the conditional put', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        new ConditionalCheckFailedException({ message: 'existing', $metadata: {} }),
      );
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    const source = { userPoolId: 'us-east-1_game', clientId: 'client-1' };
    await expect(store.record('user-a', 1_700_000_000_000, source)).resolves.toBeUndefined();
    await expect(store.record('user-a', 1_700_000_000_100, source)).resolves.toBeUndefined();
    expect(send.mock.calls).toHaveLength(2);
  });

  it('bounds eligibility by recency and minimal clock skew', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    const now = 1_700_000_000_000;
    await store.claim('user-a', now - 5_000, now, {
      userPoolId: 'us-east-1_game',
      clientId: 'client-1',
    });
    const values = send.mock.calls[0]?.[0].input.ExpressionAttributeValues as Record<
      string,
      { N?: string }
    >;
    expect(Number(values[':minimumMarkerAt']?.N)).toBe(
      Math.max(now - 5_000, now - SIGNUP_MARKER_MAX_AGE_MS),
    );
    expect(Number(values[':maximumMarkerAt']?.N)).toBe(now + SIGNUP_MARKER_CLOCK_SKEW_MS);
  });

  it('rejects an unclaimed marker that predates the browser signup start', async () => {
    const startedAt = 1_700_000_000_000;
    const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
      const values = command.input.ExpressionAttributeValues as Record<string, { N?: string }>;
      const minimumMarkerAt = Number(values[':minimumMarkerAt']?.N);
      if (minimumMarkerAt === startedAt) {
        throw new ConditionalCheckFailedException({
          message: 'marker before startedAt',
          $metadata: {},
        });
      }
      return {};
    });
    const store = createDynamoSignupMarkerStore({
      client: { send } as unknown as DynamoDBClient,
      tableName: 'drafts',
    });
    await expect(
      store.claim('user-a', startedAt, startedAt + 30_000, {
        userPoolId: 'us-east-1_game',
        clientId: 'client-1',
      }),
    ).resolves.toBe(false);
  });
});
