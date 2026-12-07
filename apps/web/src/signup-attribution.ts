import { createPublicSignupAnalyticsTag } from './analytics.js';

const STORAGE_KEY = 'prompt-runner.analytics.signup-intent';
// Keep the browser bound aligned with the backend's 30-minute claim window.
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;

export interface SignupAnalyticsTag {
  getClientId(): Promise<string | null>;
  getSessionId(): Promise<string | null>;
  signUp(): void;
}

export interface SignupAttributionOptions {
  readonly analytics?: SignupAnalyticsTag;
  readonly fetch?: typeof globalThis.fetch;
  readonly storage?: Storage;
  readonly apiBaseUrl?: string;
  readonly now?: () => number;
  readonly maxAgeMs?: number;
}

export interface SignupClaimSession {
  readonly accessToken: string;
}

interface IntentMarker {
  readonly generation: string;
  readonly startedAt: number;
  readonly clientId: string;
  readonly sessionId: string;
  readonly flow: 'ordinary' | 'direct';
}

export type SignupIntentMode = 'fresh' | 'retry' | 'direct' | 'handoff';

function randomGeneration(): string {
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function validAccessToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function storageValue(storage: Storage | undefined): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function parseIntent(value: string | null): IntentMarker | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<IntentMarker>;
    const startedAt = parsed.startedAt;
    if (
      !validIdentifier(parsed.generation) ||
      typeof startedAt !== 'number' ||
      !Number.isSafeInteger(startedAt) ||
      startedAt <= 0 ||
      !validIdentifier(parsed.clientId) ||
      !validIdentifier(parsed.sessionId)
    ) {
      return null;
    }
    return {
      generation: parsed.generation,
      startedAt,
      clientId: parsed.clientId,
      sessionId: parsed.sessionId,
      flow: parsed.flow === 'direct' ? 'direct' : 'ordinary',
    };
  } catch {
    return null;
  }
}

function setStorage(storage: Storage | undefined, marker: IntentMarker): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(marker));
    return true;
  } catch {
    return false;
  }
}

function removeStorage(storage: Storage | undefined, expected?: IntentMarker): void {
  if (!storage) return;
  try {
    if (expected) {
      const current = storageValue(storage);
      if (current !== JSON.stringify(expected)) return;
    }
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Storage is an optional attribution aid. Auth must continue when it is unavailable.
  }
}

export function createBrowserSignupAnalyticsTag(): SignupAnalyticsTag {
  return createPublicSignupAnalyticsTag();
}

export class SignupAttribution {
  private readonly analytics: SignupAnalyticsTag;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly storage: Storage | undefined;
  private readonly apiBaseUrl: string | undefined;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private cachedContext: { clientId: string; sessionId: string } | null = null;
  private prewarmPromise: Promise<void> | null = null;
  private invalidationGeneration = 0;
  private claiming = new Set<string>();
  private directHandoffReady = false;

  public constructor(options: SignupAttributionOptions = {}) {
    this.analytics = options.analytics ?? createBrowserSignupAnalyticsTag();
    this.fetchImpl = (options.fetch ?? globalThis.fetch).bind(globalThis);
    this.storage = options.storage ?? this.defaultStorage();
    this.apiBaseUrl = options.apiBaseUrl;
    this.now = options.now ?? (() => Date.now());
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  /** Start the two async tag getters before a person presses the access button. */
  public prewarm(): void {
    if (this.prewarmPromise) return;
    this.prewarmPromise = this.readAnalyticsContext().then((context) => {
      if (context) {
        this.cachedContext = context;
      } else {
        // A callback-deferred or blocked tag can become available later. Keep the cache
        // retryable without ever making an auth action await it.
        this.prewarmPromise = null;
      }
    });
  }

  private async readAnalyticsContext(): Promise<{ clientId: string; sessionId: string } | null> {
    return Promise.all([this.analytics.getClientId(), this.analytics.getSessionId()])
      .then(([clientId, sessionId]) => {
        if (validIdentifier(clientId) && validIdentifier(sessionId)) {
          return { clientId, sessionId };
        }
        return null;
      })
      .catch(() => null);
  }

  /** Record the anonymous origin synchronously before managed Cognito navigation. */
  public begin(mode: SignupIntentMode = 'fresh'): void {
    this.invalidationGeneration += 1;
    const existing = this.readValidIntent();
    if (
      existing &&
      (mode === 'retry' ||
        (mode === 'handoff' && this.directHandoffReady && existing.flow === 'direct') ||
        (mode === 'direct' && existing.flow === 'direct'))
    ) {
      if (mode === 'handoff') this.directHandoffReady = false;
      return;
    }
    if (existing) removeStorage(this.storage, existing);
    if (mode !== 'direct') this.directHandoffReady = false;
    const context = this.cachedContext;
    if (!context) return;
    const marker: IntentMarker = {
      generation: randomGeneration(),
      startedAt: this.now(),
      clientId: context.clientId,
      sessionId: context.sessionId,
      flow: mode === 'direct' ? 'direct' : 'ordinary',
    };
    setStorage(this.storage, marker);
    this.directHandoffReady = false;
  }

  /** Arm the one-process login handoff after ConfirmSignUp has actually succeeded. */
  public armDirectHandoff(): void {
    this.directHandoffReady = this.readValidIntent()?.flow === 'direct';
  }

  /** Start login while preserving only an approved retry or same-process direct handoff. */
  public beginLogin(retry = false): void {
    this.begin(retry ? 'retry' : this.directHandoffReady ? 'handoff' : 'fresh');
  }

  /** Invalidate pending work when the person logs out or starts a new session. */
  public discard(): void {
    this.invalidationGeneration += 1;
    this.directHandoffReady = false;
    this.cachedContext = null;
    this.prewarmPromise = null;
    removeStorage(this.storage);
    this.prewarm();
  }

  /**
   * Process only a verified managed-auth return. This is intentionally fire-and-forget from App:
   * claim and tag delivery can fail without delaying the authenticated game.
   */
  public async claim(session: SignupClaimSession): Promise<void> {
    const marker = this.readValidIntent();
    if (!marker || !this.apiBaseUrl || !validAccessToken(session.accessToken)) return;
    if (this.claiming.has(marker.generation)) return;
    const contextGeneration = this.invalidationGeneration;
    try {
      this.claiming.add(marker.generation);
      const currentContext = await this.readAnalyticsContext();
      if (contextGeneration !== this.invalidationGeneration) return;
      if (
        !currentContext ||
        currentContext.clientId !== marker.clientId ||
        currentContext.sessionId !== marker.sessionId
      ) {
        removeStorage(this.storage, marker);
        return;
      }

      // Claim the browser marker before the network call. Concurrent callbacks in this tab cannot
      // issue a second claim; a failed request is an honest attribution gap, never an auth failure.
      removeStorage(this.storage, marker);
      let response: Response;
      try {
        response = await this.fetchImpl(
          `${this.apiBaseUrl.replace(/\/$/u, '')}/analytics/signup-claim`,
          {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${session.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ startedAt: marker.startedAt }),
          },
        );
      } catch {
        return;
      }
      if (contextGeneration !== this.invalidationGeneration || !response.ok) return;

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return;
      }
      if (
        typeof payload !== 'object' ||
        payload === null ||
        (payload as { eligible?: unknown }).eligible !== true ||
        contextGeneration !== this.invalidationGeneration
      ) {
        return;
      }
      try {
        this.analytics.signUp();
      } catch {
        // Do not let a tag implementation failure affect the established auth session.
      }
    } finally {
      this.claiming.delete(marker.generation);
    }
  }

  private defaultStorage(): Storage | undefined {
    try {
      return globalThis.sessionStorage;
    } catch {
      return undefined;
    }
  }

  private readValidIntent(): IntentMarker | null {
    const marker = parseIntent(storageValue(this.storage));
    if (!marker) {
      if (storageValue(this.storage) !== null) removeStorage(this.storage);
      return null;
    }
    const age = this.now() - marker.startedAt;
    if (!Number.isFinite(age) || age < 0 || age > this.maxAgeMs) {
      removeStorage(this.storage, marker);
      return null;
    }
    return marker;
  }
}

export function createSignupAttribution(options: SignupAttributionOptions = {}): SignupAttribution {
  return new SignupAttribution(options);
}

export { STORAGE_KEY as SIGNUP_INTENT_STORAGE_KEY };
