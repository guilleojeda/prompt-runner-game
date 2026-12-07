import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyHandlerV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { authTimeToIsoTimestamp, recordLoginActivity } from './activity.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { context as otelContext, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  DraftConflictError,
  DraftIncompatibleError,
  DraftStorageError,
  createDynamoDraftStore,
  type DraftStore,
} from './draft.js';
import {
  DraftValidationError,
  type RobotDraft,
  validateDraft,
  validateSavedRobotName,
  validateWritableDraft,
} from '../../../shared/robot.js';
import {
  AdmissionConflictError,
  AttemptCapacityError,
  AttemptCursorError,
  AttemptDecisionsPendingError,
  AnimationPreferenceConflictError,
  AttemptNotTerminalError,
  AttemptStoreError,
  AttemptStoredIncompatibleError,
  BudgetUnavailableError,
  IdempotencyConflictError,
  ModelUnavailableError,
  QuotaExceededError,
  ReplayRecordError,
  createDynamoAttemptStore,
  S3BodyStore,
  type AttemptStore,
} from './attempt-store.js';
import {
  SavedRobotConflictError,
  SavedRobotCursorError,
  SavedRobotIncompatibleError,
  SavedRobotLimitError,
  SavedRobotStorageError,
  createDynamoSavedRobotStore,
  validateSavedRobotId,
  type SavedRobotStore,
} from './saved-robots.js';
import { summaryOf, type PersistedAttempt } from '../../../shared/server/attempt.js';
import { instrumentAwsClient } from '../../../shared/aws-client-telemetry.js';
import { logLambdaRecord, withLambdaTelemetry } from '../../../shared/lambda-telemetry.js';
import { createDynamoSignupMarkerStore, type SignupMarkerStore } from './signup-claim.js';

const APPLICATION_SCOPE = 'prompt-runner/robot';
const STORED_DRAFT_INCOMPATIBLE_MESSAGE =
  'El borrador guardado no es compatible con la versión actual.';
const STORED_ATTEMPT_INCOMPATIBLE_MESSAGE =
  'El resultado guardado no es compatible con la versión actual.';
const ATTEMPT_UNAVAILABLE_MESSAGE =
  'No se puede iniciar una partida por ahora. Podés consultar tus partidas o intentarlo más tarde.';

interface Identity {
  readonly sub: string;
  readonly authTime: unknown;
  readonly clientId: string;
  readonly userPoolId?: string;
}

interface HandlerDependencies {
  readonly store?: DraftStore;
  readonly fetch?: typeof fetch;
  readonly clientId?: string;
  readonly userInfoUrl?: string;
  readonly attemptStore?: AttemptStore;
  readonly savedRobotStore?: SavedRobotStore;
  readonly dispatch?: (attemptId: string, owner: string) => Promise<void>;
  readonly dynamoClient?: DynamoDBClient;
  readonly s3Client?: S3Client;
  readonly lambdaClient?: LambdaClient;
  readonly signupMarkerStore?: SignupMarkerStore;
  readonly now?: () => number;
}

class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const requestMethod = (event: APIGatewayProxyEventV2): string =>
  event.requestContext?.http?.method?.toUpperCase() ?? 'UNKNOWN';

const respond = (
  event: APIGatewayProxyEventV2,
  statusCode: number,
  code: string,
  body: unknown,
): APIGatewayProxyStructuredResultV2 => {
  const attemptId = (body as { attempt?: { id?: unknown } } | null)?.attempt?.id;
  logLambdaRecord('log', {
    requestId: event.requestContext?.requestId ?? 'unknown',
    method: requestMethod(event),
    status: statusCode,
    code,
    ...(typeof attemptId === 'string' ? { attemptId } : {}),
  });
  return jsonResponse(statusCode, body);
};

const jsonResponse = (statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  },
  body: JSON.stringify(body),
});

const headerValue = (event: APIGatewayProxyEventV2, name: string): string | undefined => {
  const header = Object.entries(event.headers ?? {}).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );
  return header?.[1];
};

const bearerToken = (event: APIGatewayProxyEventV2): string => {
  const authorization = headerValue(event, 'authorization');
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    throw new ApiError(401, 'unauthorized', 'Se necesita un token de acceso.');
  }
  return match[1];
};

const authorizerClaims = (event: APIGatewayProxyEventV2): Record<string, unknown> => {
  const context = event.requestContext as typeof event.requestContext & {
    authorizer?: { jwt?: { claims?: Record<string, unknown> } };
  };
  const claims = context.authorizer?.jwt?.claims;
  if (!claims) {
    throw new ApiError(401, 'unauthorized', 'La sesión no está autorizada.');
  }
  return claims;
};

const claimString = (claims: Record<string, unknown>, key: string): string | undefined => {
  const value = claims[key];
  return typeof value === 'string' ? value : undefined;
};

const userPoolIdFromIssuer = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const issuer = new URL(value);
    if (issuer.protocol !== 'https:') return undefined;
    const poolId = issuer.pathname.split('/').filter(Boolean).at(-1);
    return poolId && /^[-A-Za-z0-9_]+$/u.test(poolId) ? poolId : undefined;
  } catch {
    return undefined;
  }
};

const verifyIdentity = async (
  event: APIGatewayProxyEventV2,
  dependencies: Required<Pick<HandlerDependencies, 'clientId' | 'userInfoUrl'>> &
    Pick<HandlerDependencies, 'fetch'>,
): Promise<Identity> => {
  const claims = authorizerClaims(event);
  const sub = claimString(claims, 'sub');
  if (!sub || sub.trim() === '' || claimString(claims, 'token_use') !== 'access') {
    throw new ApiError(403, 'forbidden', 'El token no es un access token válido.');
  }
  if (claimString(claims, 'client_id') !== dependencies.clientId) {
    throw new ApiError(403, 'forbidden', 'El token no pertenece a esta aplicación.');
  }
  const scopes = claimString(claims, 'scope')?.split(/\s+/u).filter(Boolean) ?? [];
  if (!scopes.includes(APPLICATION_SCOPE)) {
    throw new ApiError(403, 'forbidden', 'El token no tiene el alcance requerido.');
  }

  const token = bearerToken(event);
  let response: Response;
  try {
    const request = (): Promise<Response> =>
      (dependencies.fetch ?? fetch)(dependencies.userInfoUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(5_000),
      });
    const parent = trace.getActiveSpan();
    if (!parent) {
      response = await request();
    } else {
      const span = trace.getTracer('prompt-runner-game-api').startSpan('Cognito.UserInfo', {
        kind: SpanKind.CLIENT,
        attributes: {
          'rpc.service': 'Cognito',
          'rpc.method': 'UserInfo',
          'http.request.method': 'GET',
        },
      });
      try {
        response = await otelContext.with(trace.setSpan(otelContext.active(), span), request);
        span.setAttribute('http.response.status_code', response.status);
        if (response.status >= 500) {
          span.setAttribute('error.type', 'dependency_error');
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'UserInfo request failed' });
        }
      } catch (error) {
        span.setAttribute('error.type', 'dependency_error');
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'UserInfo request failed' });
        throw error;
      } finally {
        span.end();
      }
    }
  } catch (error) {
    throw new ApiError(503, 'dependency_unavailable', 'No se pudo comprobar la identidad.', {
      cause: error,
    });
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(401, 'unauthorized', 'La sesión ya no está autorizada.');
  }
  if (!response.ok) {
    throw new ApiError(
      503,
      'dependency_unavailable',
      'El proveedor de identidad no respondió correctamente.',
    );
  }

  let userInfo: unknown;
  try {
    userInfo = await response.json();
  } catch (error) {
    throw new ApiError(503, 'dependency_unavailable', 'La respuesta de identidad no es válida.', {
      cause: error,
    });
  }
  if (
    typeof userInfo !== 'object' ||
    userInfo === null ||
    Array.isArray(userInfo) ||
    typeof (userInfo as Record<string, unknown>).sub !== 'string' ||
    (userInfo as Record<string, unknown>).sub !== sub
  ) {
    throw new ApiError(403, 'forbidden', 'La identidad no coincide con la sesión.');
  }
  const emailVerified = (userInfo as Record<string, unknown>).email_verified;
  if (emailVerified !== true && emailVerified !== 'true') {
    throw new ApiError(403, 'forbidden', 'La cuenta todavía no está verificada.');
  }
  return {
    sub,
    authTime: claims.auth_time,
    clientId: dependencies.clientId,
    userPoolId: userPoolIdFromIssuer(claimString(claims, 'iss')),
  };
};

const requestPath = (event: APIGatewayProxyEventV2): string =>
  event.rawPath || event.requestContext.http.path;

const requestBody = (event: APIGatewayProxyEventV2): unknown => {
  if (!event.body) {
    throw new ApiError(400, 'invalid', 'Falta el cuerpo de la solicitud.');
  }
  let text: string;
  try {
    text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  } catch (error) {
    throw new ApiError(400, 'invalid', 'El cuerpo de la solicitud no es válido.', { cause: error });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ApiError(400, 'invalid', 'El cuerpo debe ser JSON válido.', { cause: error });
  }
};

const attemptInput = (
  value: unknown,
): {
  requestKey: string;
  expectedVersion: number;
  draft: RobotDraft;
  animationEnabled: boolean;
} => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError(400, 'invalid', 'La solicitud de intento no es válida.');
  }
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).some(
      (key) => !['requestKey', 'expectedVersion', 'draft', 'animationEnabled'].includes(key),
    )
  ) {
    throw new ApiError(400, 'invalid', 'La solicitud de intento no es válida.');
  }
  if (
    typeof object.requestKey !== 'string' ||
    object.requestKey.length < 1 ||
    object.requestKey.length > 256
  ) {
    throw new ApiError(400, 'invalid', 'requestKey debe ser una cadena de hasta 256 caracteres.');
  }
  if (
    typeof object.expectedVersion !== 'number' ||
    !Number.isSafeInteger(object.expectedVersion) ||
    object.expectedVersion < 0 ||
    object.expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new ApiError(400, 'invalid', 'expectedVersion debe ser un entero no negativo.');
  }
  if (typeof object.animationEnabled !== 'boolean') {
    throw new ApiError(400, 'invalid', 'animationEnabled debe ser un booleano.');
  }
  try {
    return {
      requestKey: object.requestKey,
      expectedVersion: object.expectedVersion,
      draft: validateWritableDraft(object.draft),
      animationEnabled: object.animationEnabled,
    };
  } catch (error) {
    if (error instanceof DraftValidationError)
      throw new ApiError(error.code === 'too_large' ? 413 : 400, error.code, error.message, {
        cause: error,
      });
    throw error;
  }
};

const animationPreferenceInput = (
  value: unknown,
): { animationEnabled: boolean; expectedVersion: number } => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !['animationEnabled', 'expectedVersion'].includes(key))
  ) {
    throw new ApiError(400, 'invalid', 'La preferencia de animación no es válida.');
  }
  const object = value as Record<string, unknown>;
  if (typeof object.animationEnabled !== 'boolean') {
    throw new ApiError(400, 'invalid', 'animationEnabled debe ser un booleano.');
  }
  if (
    typeof object.expectedVersion !== 'number' ||
    !Number.isSafeInteger(object.expectedVersion) ||
    object.expectedVersion < 0 ||
    object.expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new ApiError(400, 'invalid', 'expectedVersion debe ser un entero no negativo.');
  }
  return { animationEnabled: object.animationEnabled, expectedVersion: object.expectedVersion };
};

const decisionNumberInput = (event: APIGatewayProxyEventV2): number | undefined => {
  const value = event.queryStringParameters?.decision;
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value)) {
    throw new ApiError(400, 'invalid', 'decision debe ser un entero positivo.');
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new ApiError(400, 'invalid', 'decision debe ser un entero positivo.');
  }
  return number;
};

const dispatchDefault = async (
  attemptId: string,
  owner: string,
  client?: LambdaClient,
): Promise<void> => {
  const functionName = process.env.STARTER_FUNCTION_NAME;
  if (!functionName) throw new Error('Falta STARTER_FUNCTION_NAME.');
  await (client ?? new LambdaClient({})).send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ attemptId, owner }), 'utf8'),
    }),
  );
};

const dispatchAttempt = async (
  dependencies: HandlerDependencies,
  attemptId: string,
  owner: string,
): Promise<boolean> => {
  try {
    if (dependencies.dispatch) {
      await dependencies.dispatch(attemptId, owner);
    } else {
      await dispatchDefault(attemptId, owner, dependencies.lambdaClient);
    }
    return true;
  } catch {
    logLambdaRecord('error', {
      component: 'starter-dispatch',
      attemptId,
      owner,
      code: 'dependency_error',
    });
    return false;
  }
};

const pathParts = (event: APIGatewayProxyEventV2): string[] =>
  requestPath(event).split('/').filter(Boolean);
const summaryResponse = (attempt: PersistedAttempt): Record<string, unknown> => ({
  attempt: summaryOf(attempt),
});

const incompatibleConfiguration = (cause: unknown): ApiError =>
  new ApiError(
    409,
    'configuration_incompatible',
    'La configuración del intento no es compatible con la versión actual.',
    { cause },
  );

const configurationResponse = (attempt: PersistedAttempt): Record<string, unknown> => {
  if (attempt.status === 'pending' || attempt.status === 'running') {
    throw new ApiError(
      409,
      'configuration_pending',
      'La configuración solo está disponible para un intento cerrado.',
    );
  }

  let draft: RobotDraft;
  try {
    draft = validateDraft(attempt.draft);
  } catch (error) {
    throw incompatibleConfiguration(error);
  }
  return { attemptId: attempt.id, draft };
};

const putInput = (value: unknown): { expectedVersion: number; draft: RobotDraft } => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, 'expectedVersion') ||
    !Object.prototype.hasOwnProperty.call(value, 'draft') ||
    Object.keys(value).some((key) => key !== 'expectedVersion' && key !== 'draft')
  ) {
    throw new ApiError(400, 'invalid', 'La solicitud debe incluir expectedVersion y draft.');
  }
  const input = value as { expectedVersion: unknown; draft: unknown };
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 0 ||
    input.expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new ApiError(400, 'invalid', 'expectedVersion debe ser un entero no negativo.');
  }
  try {
    return { expectedVersion: input.expectedVersion, draft: validateWritableDraft(input.draft) };
  } catch (error) {
    if (error instanceof DraftValidationError) {
      throw new ApiError(error.code === 'too_large' ? 413 : 400, error.code, error.message, {
        cause: error,
      });
    }
    throw error;
  }
};

const savedRobotPutInput = (
  value: unknown,
): {
  expectedVersion: number;
  name: string;
  draft: RobotDraft;
} => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, 'expectedVersion') ||
    !Object.prototype.hasOwnProperty.call(value, 'name') ||
    !Object.prototype.hasOwnProperty.call(value, 'draft') ||
    Object.keys(value).some((key) => !['expectedVersion', 'name', 'draft'].includes(key))
  ) {
    throw new ApiError(400, 'invalid', 'La solicitud debe incluir expectedVersion, name y draft.');
  }
  const input = value as { expectedVersion: unknown; name: unknown; draft: unknown };
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 0 ||
    input.expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new ApiError(400, 'invalid', 'expectedVersion debe ser un entero no negativo.');
  }
  let name: string;
  try {
    name = validateSavedRobotName(input.name);
  } catch (error) {
    if (error instanceof DraftValidationError) {
      throw new ApiError(400, error.code, error.message, { cause: error });
    }
    throw error;
  }
  try {
    return {
      expectedVersion: input.expectedVersion,
      name,
      draft: validateWritableDraft(input.draft),
    };
  } catch (error) {
    if (error instanceof DraftValidationError) {
      throw new ApiError(error.code === 'too_large' ? 413 : 400, error.code, error.message, {
        cause: error,
      });
    }
    throw error;
  }
};

const savedRobotDeleteInput = (value: unknown): { expectedVersion: number } => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, 'expectedVersion') ||
    Object.keys(value).some((key) => key !== 'expectedVersion')
  ) {
    throw new ApiError(400, 'invalid', 'La solicitud debe incluir expectedVersion.');
  }
  const expectedVersion = (value as { expectedVersion: unknown }).expectedVersion;
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new ApiError(400, 'invalid', 'expectedVersion debe ser un entero no negativo.');
  }
  return { expectedVersion };
};

const savedRobotIdInput = (value: string): string => {
  try {
    return validateSavedRobotId(decodeURIComponent(value));
  } catch (error) {
    throw new ApiError(400, 'invalid', 'El identificador de la configuración no es válido.', {
      cause: error,
    });
  }
};

const currentConflict = (error: DraftConflictError): Record<string, unknown> => ({
  code: 'conflict',
  message: error.message,
  current: error.current,
});

const configFrom = (dependencies: HandlerDependencies) => {
  const clientId = dependencies.clientId ?? process.env.COGNITO_CLIENT_ID;
  const userInfoUrl = dependencies.userInfoUrl ?? process.env.COGNITO_USERINFO_URL;
  if (!clientId || !userInfoUrl) {
    throw new ApiError(500, 'configuration', 'Falta la configuración de identidad de la API.');
  }
  try {
    const parsed = new URL(userInfoUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch (error) {
    throw new ApiError(500, 'configuration', 'La URL de UserInfo no es válida.', { cause: error });
  }
  return { clientId, userInfoUrl };
};

const signupClaimInput = (value: unknown): number => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(value, 'startedAt')
  ) {
    throw new ApiError(400, 'invalid', 'La solicitud debe incluir startedAt.');
  }
  const startedAt = (value as { startedAt: unknown }).startedAt;
  if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt < 0) {
    throw new ApiError(400, 'invalid', 'startedAt debe ser un entero epoch en milisegundos.');
  }
  return startedAt;
};

export const handleRequest = async (
  event: APIGatewayProxyEventV2,
  dependencies: HandlerDependencies = {},
): Promise<APIGatewayProxyStructuredResultV2> => {
  try {
    const method = event.requestContext.http.method.toUpperCase();
    const parts = pathParts(event);
    const isDraft = parts.length === 1 && parts[0] === 'draft';
    const isSavedRobotCollection = parts.length === 1 && parts[0] === 'robots';
    const isSavedRobotItem = parts.length === 2 && parts[0] === 'robots';
    const isAttemptCollection = parts.length === 1 && parts[0] === 'attempts';
    const isAttemptRequest = parts.length === 2 && parts[0] === 'attempt-requests';
    const isAttemptItem = parts.length === 2 && parts[0] === 'attempts';
    const isAttemptAction =
      parts.length === 3 &&
      parts[0] === 'attempts' &&
      (parts[2] === 'start' || parts[2] === 'cancel');
    const isAttemptReplay = parts.length === 3 && parts[0] === 'attempts' && parts[2] === 'replay';
    const isAttemptConfiguration =
      parts.length === 3 && parts[0] === 'attempts' && parts[2] === 'configuration';
    const isAttemptDecisions =
      parts.length === 3 && parts[0] === 'attempts' && parts[2] === 'decisions';
    const isPresentationComplete =
      parts.length === 3 && parts[0] === 'attempts' && parts[2] === 'presentation-complete';
    const isAnimationPreference = parts.length === 1 && parts[0] === 'animation-preference';
    const isQuota = parts.length === 1 && parts[0] === 'quota';
    const isSignupClaim =
      parts.length === 2 && parts[0] === 'analytics' && parts[1] === 'signup-claim';
    const supported =
      (isDraft && (method === 'GET' || method === 'PUT')) ||
      (isSavedRobotCollection && method === 'GET') ||
      (isSavedRobotItem && (method === 'GET' || method === 'PUT' || method === 'DELETE')) ||
      (isAttemptCollection && (method === 'GET' || method === 'POST')) ||
      (isAttemptRequest && method === 'GET') ||
      (isAttemptItem && method === 'GET') ||
      (isAttemptAction && method === 'POST') ||
      (isAttemptReplay && method === 'GET') ||
      (isAttemptConfiguration && method === 'GET') ||
      (isAttemptDecisions && method === 'GET') ||
      (isPresentationComplete && method === 'POST') ||
      (isAnimationPreference && (method === 'GET' || method === 'PUT')) ||
      (isQuota && method === 'GET') ||
      (isSignupClaim && method === 'POST');
    if (!supported) {
      return respond(event, 404, 'not_found', {
        code: 'not_found',
        message: 'Ruta no encontrada.',
      });
    }
    if (
      event.queryStringParameters?.owner !== undefined ||
      event.queryStringParameters?.sub !== undefined
    ) {
      return respond(event, 400, 'invalid', {
        code: 'invalid',
        message: 'El propietario lo determina la sesión.',
      });
    }
    const config = configFrom(dependencies);
    const identity = await verifyIdentity(event, { ...config, fetch: dependencies.fetch });
    if (isSignupClaim) {
      const startedAt = signupClaimInput(requestBody(event));
      let eligible = false;
      try {
        const markerStore =
          dependencies.signupMarkerStore ??
          createDynamoSignupMarkerStore(
            dependencies.dynamoClient === undefined ? {} : { client: dependencies.dynamoClient },
          );
        if (identity.userPoolId) {
          eligible = await markerStore.claim(
            identity.sub,
            startedAt,
            dependencies.now?.() ?? Date.now(),
            { userPoolId: identity.userPoolId, clientId: identity.clientId },
          );
        }
      } catch {
        // Signup measurement is non-critical; bounded storage failures leave
        // the authenticated game request successful but ineligible.
        logLambdaRecord('error', { component: 'signup-claim', code: 'dependency_error' });
      }
      return respond(event, 200, 'ok', { eligible });
    }
    if (isSavedRobotCollection || isSavedRobotItem) {
      const savedRobotStore =
        dependencies.savedRobotStore ??
        createDynamoSavedRobotStore(
          dependencies.dynamoClient === undefined ? {} : { client: dependencies.dynamoClient },
        );
      if (isSavedRobotCollection) {
        return respond(
          event,
          200,
          'ok',
          await savedRobotStore.list(identity.sub, event.queryStringParameters?.cursor, 20),
        );
      }
      const id = savedRobotIdInput(parts[1]);
      if (method === 'GET') {
        const robot = await savedRobotStore.get(identity.sub, id);
        if (!robot) throw new ApiError(404, 'not_found', 'Configuración no encontrada.');
        return respond(event, 200, 'ok', robot);
      }
      if (method === 'PUT') {
        const input = savedRobotPutInput(requestBody(event));
        return respond(
          event,
          200,
          'ok',
          await savedRobotStore.put(
            identity.sub,
            id,
            input.expectedVersion,
            input.name,
            input.draft,
          ),
        );
      }
      const input = savedRobotDeleteInput(requestBody(event));
      return respond(
        event,
        200,
        'ok',
        await savedRobotStore.delete(identity.sub, id, input.expectedVersion),
      );
    }
    const draftStore =
      dependencies.store ??
      createDynamoDraftStore(
        dependencies.dynamoClient === undefined ? {} : { client: dependencies.dynamoClient },
      );
    if (isDraft && method === 'GET') {
      const lastLoginAt = authTimeToIsoTimestamp(identity.authTime);
      if (lastLoginAt !== undefined) {
        try {
          await recordLoginActivity(identity.sub, lastLoginAt, dependencies.dynamoClient);
        } catch {
          logLambdaRecord('error', {
            component: 'login-activity',
            requestId: event.requestContext.requestId ?? 'unknown',
            code: 'dependency_error',
          });
        }
      }
      return respond(event, 200, 'ok', await draftStore.get(identity.sub));
    }
    if (isDraft && method === 'PUT') {
      const input = putInput(requestBody(event));
      return respond(
        event,
        200,
        'ok',
        await draftStore.put(identity.sub, input.expectedVersion, input.draft),
      );
    }

    const attemptStore =
      dependencies.attemptStore ??
      createDynamoAttemptStore({
        ...(dependencies.dynamoClient === undefined ? {} : { client: dependencies.dynamoClient }),
        bodyStore: new S3BodyStore(
          dependencies.s3Client === undefined ? {} : { client: dependencies.s3Client },
        ),
      });
    if (isAttemptCollection && method === 'POST') {
      const input = attemptInput(requestBody(event));
      const admitted = await attemptStore.admit({ owner: identity.sub, ...input });
      const dispatchConfirmed = admitted.admitted
        ? await dispatchAttempt(dependencies, admitted.attempt.id, identity.sub)
        : (await attemptStore.get(identity.sub, admitted.attempt.id))?.status === 'pending'
          ? await dispatchAttempt(dependencies, admitted.attempt.id, identity.sub)
          : false;
      return respond(event, 200, 'ok', { attempt: admitted.attempt, dispatchConfirmed });
    }
    if (isAnimationPreference && method === 'GET') {
      return respond(event, 200, 'ok', await attemptStore.getAnimationPreference(identity.sub));
    }
    if (isAnimationPreference && method === 'PUT') {
      const input = animationPreferenceInput(requestBody(event));
      return respond(
        event,
        200,
        'ok',
        await attemptStore.putAnimationPreference(
          identity.sub,
          input.animationEnabled,
          input.expectedVersion,
        ),
      );
    }
    if (isAttemptCollection && method === 'GET') {
      const cursor = event.queryStringParameters?.cursor;
      const result = await attemptStore.list(identity.sub, cursor, 20).catch((error: unknown) => {
        if (error instanceof AttemptStoredIncompatibleError) {
          throw new ApiError(
            500,
            'stored_attempt_incompatible',
            STORED_ATTEMPT_INCOMPATIBLE_MESSAGE,
            {
              cause: error,
            },
          );
        }
        throw error;
      });
      return respond(event, 200, 'ok', result);
    }
    if (isAttemptRequest) {
      const requestKey = decodeURIComponent(parts[1]);
      const attempt = await attemptStore.getByRequest(identity.sub, requestKey);
      if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      return respond(event, 200, 'ok', summaryResponse(attempt));
    }
    if (isQuota) {
      return respond(event, 200, 'ok', await attemptStore.quota(identity.sub));
    }
    if (isAttemptAction) {
      const attemptId = decodeURIComponent(parts[1]);
      if (parts[2] === 'cancel') {
        const attempt = await attemptStore.requestCancel(identity.sub, attemptId);
        if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
        return respond(event, 200, 'ok', summaryResponse(attempt));
      }
      const current = await attemptStore.closeExpired(identity.sub, attemptId);
      if (!current) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      if (current.status !== 'pending')
        return respond(event, 200, 'ok', {
          attempt: summaryOf(current),
          dispatchConfirmed: false,
        });
      const dispatchConfirmed = await dispatchAttempt(dependencies, attemptId, identity.sub);
      const attempt = (await attemptStore.get(identity.sub, attemptId)) ?? current;
      return respond(event, 200, 'ok', {
        attempt: summaryOf(attempt),
        dispatchConfirmed,
      });
    }
    if (isAttemptReplay) {
      const attemptId = decodeURIComponent(parts[1]);
      let attempt = await attemptStore.get(identity.sub, attemptId);
      if (attempt && (attempt.status === 'pending' || attempt.status === 'running')) {
        attempt = await attemptStore.closeExpired(identity.sub, attemptId);
      }
      if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      const record = await attemptStore.getReplayRecord(identity.sub, attemptId);
      if (!record) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      return respond(event, 200, 'ok', { record });
    }
    if (isAttemptConfiguration) {
      const attemptId = decodeURIComponent(parts[1]);
      let attempt: PersistedAttempt | undefined;
      try {
        attempt = await attemptStore.get(identity.sub, attemptId);
      } catch (error) {
        if (
          error instanceof DraftValidationError ||
          error instanceof AttemptStoredIncompatibleError
        ) {
          throw incompatibleConfiguration(error);
        }
        throw error;
      }
      if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      return respond(event, 200, 'ok', configurationResponse(attempt));
    }
    if (isAttemptDecisions) {
      const attemptId = decodeURIComponent(parts[1]);
      const decisionNumber = decisionNumberInput(event);
      try {
        if (decisionNumber === undefined) {
          const index = await attemptStore.getDecisionIndex(identity.sub, attemptId);
          if (!index) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
          return respond(event, 200, 'ok', index);
        }
        const detail = await attemptStore.getDecision(identity.sub, attemptId, decisionNumber);
        if (!detail) throw new ApiError(404, 'not_found', 'Decisión no encontrada.');
        return respond(event, 200, 'ok', detail);
      } catch (error) {
        if (error instanceof AttemptStoredIncompatibleError) {
          throw new ApiError(
            500,
            'stored_attempt_incompatible',
            STORED_ATTEMPT_INCOMPATIBLE_MESSAGE,
            { cause: error },
          );
        }
        throw error;
      }
    }
    if (isPresentationComplete) {
      const attemptId = decodeURIComponent(parts[1]);
      const attempt = await attemptStore.markPresentationComplete(identity.sub, attemptId);
      if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      return respond(event, 200, 'ok', { attempt: summaryOf(attempt) });
    }
    if (isAttemptItem && method === 'GET') {
      const attemptId = decodeURIComponent(parts[1]);
      const attempt = await attemptStore
        .closeExpired(identity.sub, attemptId)
        .catch((error: unknown) => {
          if (error instanceof AttemptStoredIncompatibleError) {
            throw new ApiError(
              500,
              'stored_attempt_incompatible',
              STORED_ATTEMPT_INCOMPATIBLE_MESSAGE,
              { cause: error },
            );
          }
          throw error;
        });
      if (!attempt) throw new ApiError(404, 'not_found', 'Intento no encontrado.');
      return respond(event, 200, 'ok', summaryResponse(attempt));
    }
    throw new ApiError(404, 'not_found', 'Ruta no encontrada.');
  } catch (error) {
    if (error instanceof SavedRobotCursorError || error instanceof AttemptCursorError) {
      return respond(event, 400, 'invalid', {
        code: 'invalid',
        message: error.message,
      });
    }
    if (error instanceof SavedRobotConflictError) {
      if (!error.current) {
        return respond(event, 404, 'not_found', {
          code: 'not_found',
          message: 'Configuración no encontrada.',
        });
      }
      return respond(event, 409, 'conflict', {
        code: 'conflict',
        message: error.message,
        current: error.current,
      });
    }
    if (error instanceof SavedRobotLimitError) {
      return respond(event, 409, 'saved_robot_limit', {
        code: 'saved_robot_limit',
        message: error.message,
      });
    }
    if (error instanceof SavedRobotIncompatibleError) {
      return respond(event, 500, 'stored_robot_incompatible', {
        code: 'stored_robot_incompatible',
        message: 'La configuración guardada no es compatible con la versión actual.',
      });
    }
    if (error instanceof SavedRobotStorageError) {
      return respond(event, 503, 'dependency_unavailable', {
        code: 'dependency_unavailable',
        message: 'No se pudo acceder a las configuraciones guardadas.',
      });
    }
    if (error instanceof DraftConflictError) {
      return respond(event, 409, 'conflict', currentConflict(error));
    }
    if (error instanceof AnimationPreferenceConflictError) {
      return respond(event, 409, 'conflict', {
        code: 'conflict',
        message: error.message,
        current: error.current,
      });
    }
    if (error instanceof AttemptNotTerminalError) {
      return respond(event, 409, 'presentation_pending', {
        code: 'presentation_pending',
        message: error.message,
      });
    }
    if (error instanceof AttemptDecisionsPendingError) {
      return respond(event, 409, 'decisions_pending', {
        code: 'decisions_pending',
        message: error.message,
      });
    }
    if (error instanceof ReplayRecordError) {
      return respond(event, 409, 'replay_unavailable', {
        code: 'replay_unavailable',
        message: error.message,
      });
    }
    if (error instanceof ApiError) {
      return respond(event, error.statusCode, error.code, {
        code: error.code,
        message: error.message,
      });
    }
    if (error instanceof DraftIncompatibleError) {
      return respond(event, 500, 'stored_draft_incompatible', {
        code: 'stored_draft_incompatible',
        message: STORED_DRAFT_INCOMPATIBLE_MESSAGE,
      });
    }
    if (error instanceof DraftStorageError) {
      return respond(event, 503, 'dependency_unavailable', {
        code: 'dependency_unavailable',
        message: 'No se pudo acceder a la configuración.',
      });
    }
    if (error instanceof IdempotencyConflictError) {
      return respond(event, 409, 'idempotency_conflict', {
        code: 'idempotency_conflict',
        message: error.message,
      });
    }
    if (error instanceof ModelUnavailableError) {
      return respond(event, 400, 'invalid', { code: 'invalid', message: error.message });
    }
    if (error instanceof QuotaExceededError) {
      return respond(event, 429, 'quota_exceeded', {
        code: 'quota_exceeded',
        message: error.message,
      });
    }
    if (error instanceof AttemptCapacityError) {
      return respond(event, 429, 'attempt_unavailable', {
        code: 'attempt_unavailable',
        message: ATTEMPT_UNAVAILABLE_MESSAGE,
      });
    }
    if (error instanceof BudgetUnavailableError) {
      return respond(event, 503, 'attempt_unavailable', {
        code: 'attempt_unavailable',
        message: ATTEMPT_UNAVAILABLE_MESSAGE,
      });
    }
    if (error instanceof AdmissionConflictError) {
      return respond(event, 409, 'conflict', { code: 'conflict', message: error.message });
    }
    if (error instanceof AttemptStoreError) {
      return respond(event, 503, 'dependency_unavailable', {
        code: 'dependency_unavailable',
        message: error.message,
      });
    }
    return respond(event, 500, 'internal', {
      code: 'internal',
      message: 'Ocurrió un error inesperado.',
    });
  }
};

const dynamoClient = instrumentAwsClient(new DynamoDBClient({}));
const s3Client = instrumentAwsClient(new S3Client({}));
const lambdaClient = instrumentAwsClient(new LambdaClient({}));

export const handler: APIGatewayProxyHandlerV2 = (event, context: Context) =>
  withLambdaTelemetry('game-api', context.awsRequestId, () =>
    handleRequest(event, { dynamoClient, s3Client, lambdaClient }),
  );
