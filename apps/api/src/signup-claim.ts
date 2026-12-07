import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

/** The marker is deliberately not an analytics event or an account profile field. */
export const SIGNUP_MARKER_SORT_KEY = 'SIGNUP#POST_CONFIRMATION';
export const SIGNUP_MARKER_MAX_AGE_MS = 30 * 60 * 1_000;
export const SIGNUP_MARKER_CLOCK_SKEW_MS = 2 * 60 * 1_000;
export const SIGNUP_MARKER_OPERATION_TIMEOUT_MS = 1_000;

export interface SignupMarkerSource {
  readonly userPoolId: string;
  readonly clientId: string;
}

export interface SignupMarkerStore {
  /** Atomically consumes a recent marker; false means no eligible marker exists. */
  claim(sub: string, startedAt: number, now: number, source: SignupMarkerSource): Promise<boolean>;
  /** Records the first authoritative confirmation and preserves it on retries. */
  record(sub: string, markerAt: number, source: SignupMarkerSource): Promise<void>;
}

export interface DynamoSignupMarkerStoreOptions {
  readonly client?: DynamoDBClient;
  readonly tableName?: string;
}

const isConditionalFailure = (error: unknown): boolean =>
  error instanceof ConditionalCheckFailedException ||
  (error instanceof Error && error.name === 'ConditionalCheckFailedException');

const keyFor = (sub: string, clientId: string): Record<string, AttributeValue> =>
  marshall({ PK: `USER#${sub}`, SK: `${SIGNUP_MARKER_SORT_KEY}#${clientId}` });

const valuesFor = (values: Record<string, unknown>): Record<string, AttributeValue> =>
  marshall(values, { removeUndefinedValues: true });

/**
 * The marker and the user's existing draft records share the retained table so
 * account deletion has one partition to enumerate. The claim is a conditional
 * update, so concurrent browser calls and trigger retries cannot double-use it.
 */
export const createDynamoSignupMarkerStore = (
  options: DynamoSignupMarkerStoreOptions = {},
): SignupMarkerStore => {
  const client = options.client ?? new DynamoDBClient({ maxAttempts: 1 });
  const tableName = options.tableName ?? process.env.DRAFT_TABLE_NAME;
  if (!tableName) throw new Error('Falta DRAFT_TABLE_NAME.');

  const claim = async (
    sub: string,
    startedAt: number,
    now: number,
    source: SignupMarkerSource,
  ): Promise<boolean> => {
    const minimumMarkerAt = Math.max(startedAt, now - SIGNUP_MARKER_MAX_AGE_MS);
    const maximumMarkerAt = now + SIGNUP_MARKER_CLOCK_SKEW_MS;
    try {
      await client.send(
        new UpdateItemCommand({
          TableName: tableName,
          Key: keyFor(sub, source.clientId),
          UpdateExpression: 'SET #claimedAt = :claimedAt',
          ConditionExpression:
            'attribute_exists(#markerAt) AND attribute_not_exists(#claimedAt) AND #markerAt >= :minimumMarkerAt AND #markerAt <= :maximumMarkerAt AND #sourcePoolId = :sourcePoolId AND #sourceClientId = :sourceClientId',
          ExpressionAttributeNames: {
            '#markerAt': 'markerAt',
            '#claimedAt': 'claimedAt',
            '#sourcePoolId': 'sourcePoolId',
            '#sourceClientId': 'sourceClientId',
          },
          ExpressionAttributeValues: valuesFor({
            ':claimedAt': now,
            ':minimumMarkerAt': minimumMarkerAt,
            ':maximumMarkerAt': maximumMarkerAt,
            ':sourcePoolId': source.userPoolId,
            ':sourceClientId': source.clientId,
          }),
          ReturnValues: 'NONE',
        }),
        { abortSignal: AbortSignal.timeout(SIGNUP_MARKER_OPERATION_TIMEOUT_MS) },
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  };

  const record = async (
    sub: string,
    markerAt: number,
    source: SignupMarkerSource,
  ): Promise<void> => {
    try {
      await client.send(
        new PutItemCommand({
          TableName: tableName,
          Item: marshall(
            {
              PK: `USER#${sub}`,
              SK: `${SIGNUP_MARKER_SORT_KEY}#${source.clientId}`,
              markerAt,
              sourcePoolId: source.userPoolId,
              sourceClientId: source.clientId,
            },
            { removeUndefinedValues: true },
          ),
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          ReturnValues: 'NONE',
        }),
        { abortSignal: AbortSignal.timeout(SIGNUP_MARKER_OPERATION_TIMEOUT_MS) },
      );
    } catch (error) {
      // A PostConfirmation retry must leave the first timestamp untouched.
      if (isConditionalFailure(error)) return;
      throw error;
    }
  };

  return { claim, record };
};
