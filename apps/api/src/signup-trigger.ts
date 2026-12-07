import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { PostConfirmationTriggerEvent, PostConfirmationTriggerHandler } from 'aws-lambda';
import { createDynamoSignupMarkerStore, type SignupMarkerStore } from './signup-claim.js';

export interface SignupTriggerDependencies {
  readonly markerStore?: SignupMarkerStore;
  readonly now?: () => number;
}

const isConfirmSignUp = (
  event: PostConfirmationTriggerEvent,
): event is Extract<
  PostConfirmationTriggerEvent,
  { triggerSource: 'PostConfirmation_ConfirmSignUp' }
> => event.triggerSource === 'PostConfirmation_ConfirmSignUp';

const isValidConfirmedAttributes = (event: PostConfirmationTriggerEvent): boolean => {
  const attributes = event.request.userAttributes;
  return (
    typeof event.userPoolId === 'string' &&
    event.userPoolId.length > 0 &&
    typeof event.callerContext.clientId === 'string' &&
    event.callerContext.clientId.length > 0 &&
    typeof attributes.sub === 'string' &&
    attributes.sub.length > 0 &&
    attributes.email_verified === 'true'
  );
};

/**
 * Records only the authoritative Cognito confirmation marker. This handler
 * never emits analytics, receives no browser data, and returns the original
 * event even when its bounded marker write cannot complete so confirmation is
 * not coupled to measurement availability.
 */
export const handlePostConfirmation = async (
  event: PostConfirmationTriggerEvent,
  dependencies: SignupTriggerDependencies = {},
): Promise<PostConfirmationTriggerEvent> => {
  if (!isConfirmSignUp(event) || !isValidConfirmedAttributes(event)) return event;

  try {
    const markerStore =
      dependencies.markerStore ??
      createDynamoSignupMarkerStore({ client: new DynamoDBClient({ maxAttempts: 1 }) });
    await markerStore.record(event.request.userAttributes.sub, dependencies.now?.() ?? Date.now(), {
      userPoolId: event.userPoolId,
      clientId: event.callerContext.clientId,
    });
  } catch {
    // PostConfirmation must remain non-blocking for authentication. The API
    // claim is intentionally ineligible when this marker was not persisted.
  }
  return event;
};

export const handler: PostConfirmationTriggerHandler = (event) => handlePostConfirmation(event);
