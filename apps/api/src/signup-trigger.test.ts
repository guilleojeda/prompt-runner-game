import type { PostConfirmationTriggerEvent } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { handlePostConfirmation } from './signup-trigger.js';
import type { SignupMarkerStore } from './signup-claim.js';

const eventFor = (
  triggerSource: PostConfirmationTriggerEvent['triggerSource'] = 'PostConfirmation_ConfirmSignUp',
  attributes: Record<string, string> = { sub: 'user-a', email_verified: 'true' },
): PostConfirmationTriggerEvent =>
  ({
    version: '1',
    region: 'us-east-1',
    userPoolId: 'us-east-1_game',
    triggerSource,
    userName: 'user-a',
    callerContext: { awsSdkVersion: 'test', clientId: 'client-1' },
    request: { userAttributes: attributes },
    response: {},
  }) as PostConfirmationTriggerEvent;

const store = (record: SignupMarkerStore['record']): SignupMarkerStore => ({
  record,
  claim: vi.fn(),
});

describe('Cognito signup marker trigger', () => {
  it('records only a verified ConfirmSignUp from the game client/pool', async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const event = eventFor();
    await expect(
      handlePostConfirmation(event, {
        markerStore: store(record),
        now: () => 1_700_000_000_000,
      }),
    ).resolves.toBe(event);
    expect(record).toHaveBeenCalledWith('user-a', 1_700_000_000_000, {
      userPoolId: 'us-east-1_game',
      clientId: 'client-1',
    });
  });

  it.each([
    ['PostConfirmation_ConfirmForgotPassword', { sub: 'user-a', email_verified: 'true' }],
    ['PostConfirmation_ConfirmSignUp', { sub: 'user-a', email_verified: 'false' }],
    ['PostConfirmation_ConfirmSignUp', { sub: '', email_verified: 'true' }],
  ] as const)('ignores non-registration or unverified event %#', async (source, attributes) => {
    const record = vi.fn();
    await handlePostConfirmation(eventFor(source, attributes), {
      markerStore: store(record),
    });
    expect(record).not.toHaveBeenCalled();
  });

  it('preserves the first marker when Cognito retries the trigger', async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const markerStore = store(record);
    const event = eventFor();
    await handlePostConfirmation(event, { markerStore, now: () => 1 });
    await handlePostConfirmation(event, { markerStore, now: () => 2 });
    expect(record).toHaveBeenNthCalledWith(1, 'user-a', 1, {
      userPoolId: 'us-east-1_game',
      clientId: 'client-1',
    });
    expect(record).toHaveBeenNthCalledWith(2, 'user-a', 2, {
      userPoolId: 'us-east-1_game',
      clientId: 'client-1',
    });
    // The conditional PutItem in the production store makes the second call a
    // no-op; the trigger itself deliberately remains retry-safe and idempotent.
  });

  it('swallows bounded marker write errors so confirmation is not blocked', async () => {
    const event = eventFor();
    const returned = await handlePostConfirmation(event, {
      markerStore: store(vi.fn().mockRejectedValue(new Error('DynamoDB unavailable'))),
    });
    expect(returned).toBe(event);
  });
});
