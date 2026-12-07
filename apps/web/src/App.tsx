import { Component, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  AuthFailure,
  type AuthClient,
  type AuthConfig,
  type AuthSession,
  createAuthClient,
  loadAuthConfig,
} from './auth.js';
import { createDraftApiClient, type DraftApi } from './draft-api.js';
import { createSavedRobotApiClient, type SavedRobotApi } from './saved-robot-api.js';
import { type RobotEditorHandle } from './RobotEditor.js';
import { createAttemptApiClient, type AttemptApi } from './attempt-api.js';
import { GameWorkspace, type GameWorkspaceHandle } from './GameWorkspace.js';
import { clearAttemptRecovery } from './attempt-recovery.js';
import { type ApiAccessSnapshot, type ApiAuthRequired, type ApiTokenProvider } from './api-auth.js';
import {
  CognitoPendingConfirmationClient,
  ConfirmationFailure,
  type PendingConfirmationClient,
} from './pending-confirmation.js';
import {
  createSignupAttribution,
  type SignupAttribution,
  type SignupIntentMode,
} from './signup-attribution.js';
import { startPublicAnalytics } from './analytics.js';

type AppPhase =
  | 'loading'
  | 'visitor'
  | 'signing-in'
  | 'account'
  | 'logging-out'
  | 'pending-confirmation'
  | 'error';
type RetryAction = 'config' | 'restore' | 'login' | 'logout';
type ConfirmationOperation = 'confirm' | 'resend' | null;

export interface AppProps {
  authClient?: AuthClient;
  draftApi?: DraftApi;
  savedRobotApi?: SavedRobotApi;
  attemptApi?: AttemptApi;
  confirmationClient?: PendingConfirmationClient;
  configLoader?: () => Promise<AuthConfig>;
  clientFactory?: (config: AuthConfig) => AuthClient;
  draftApiFactory?: (config: AuthConfig, tokenProvider: ApiTokenProvider) => DraftApi;
  savedRobotApiFactory?: (config: AuthConfig, tokenProvider: ApiTokenProvider) => SavedRobotApi;
  attemptApiFactory?: (config: AuthConfig, tokenProvider: ApiTokenProvider) => AttemptApi;
  confirmationClientFactory?: (config: AuthConfig) => PendingConfirmationClient;
  signupAttribution?: SignupAttribution;
  signupAttributionFactory?: (config: AuthConfig) => SignupAttribution;
}

function errorMessage(error: unknown): string {
  if (error instanceof AuthFailure) {
    return error.message;
  }
  return 'No se pudo completar la operación. Intentá de nuevo.';
}

function confirmationErrorMessage(error: unknown): string {
  if (error instanceof ConfirmationFailure) {
    return error.message;
  }
  return 'No se pudo completar la confirmación. Intentá de nuevo.';
}

function createDefaultConfirmationClient(config: AuthConfig): PendingConfirmationClient {
  return new CognitoPendingConfirmationClient(config);
}

function createDefaultSignupAttribution(config: AuthConfig): SignupAttribution {
  return createSignupAttribution({ apiBaseUrl: config.apiBaseUrl });
}

function prepareSignupAttribution(
  ref: { current: SignupAttribution | null },
  factory: (config: AuthConfig) => SignupAttribution,
  config: AuthConfig,
): void {
  try {
    ref.current ??= factory(config);
    ref.current.prewarm();
  } catch {
    // Analytics is an optional attribution aid. Never make config or auth depend on it.
  }
}

function prewarmSignupAttribution(ref: { current: SignupAttribution | null }): void {
  try {
    ref.current?.prewarm();
  } catch {
    // Analytics is an optional attribution aid. Never make auth depend on it.
  }
}

function beginSignupAttribution(
  ref: { current: SignupAttribution | null },
  mode: SignupIntentMode = 'fresh',
): void {
  try {
    ref.current?.begin(mode);
  } catch {
    // Analytics is an optional attribution aid. Never make auth depend on it.
  }
}

function armDirectSignupHandoff(ref: { current: SignupAttribution | null }): void {
  try {
    ref.current?.armDirectHandoff();
  } catch {
    // Analytics is an optional attribution aid. Never make auth depend on it.
  }
}

function discardSignupAttribution(ref: { current: SignupAttribution | null }): void {
  try {
    ref.current?.discard();
  } catch {
    // Analytics is an optional attribution aid. Never make logout depend on it.
  }
}

function claimSignupAttribution(
  ref: { current: SignupAttribution | null },
  session: AuthSession,
): void {
  try {
    const claim = ref.current?.claim({ accessToken: session.user.access_token });
    if (claim) void claim.catch(() => undefined);
  } catch {
    // Analytics is an optional attribution aid. Never make auth depend on it.
  }
}

function startPublicAnalyticsSafely(): void {
  try {
    startPublicAnalytics();
  } catch {
    // Analytics is an optional attribution aid. Never make auth depend on it.
  }
}

function isAuthCallbackLocation(): boolean {
  const href = globalThis.location?.href;
  if (!href) return false;
  try {
    const url = new URL(href);
    return url.searchParams.has('code') || url.searchParams.has('error');
  } catch {
    return false;
  }
}

function isTransientCallbackFailure(error: unknown): boolean {
  if (!(error instanceof AuthFailure)) return false;
  if (error.code === 'network') return true;
  const cause = error.cause;
  if (cause instanceof TypeError) return true;
  if (typeof cause === 'object' && cause !== null) {
    const details = [
      (cause as { message?: unknown }).message,
      (cause as { error?: unknown }).error,
      (cause as { error_description?: unknown }).error_description,
    ]
      .filter((value): value is string => typeof value === 'string')
      .join(' ');
    return /network|fetch|timeout|temporar|service[_ -]?unavailable|server[_ -]?error|rate limit|throttl|\b(?:429|500|502|503|504)\b/i.test(
      details,
    );
  }
  return false;
}

function LoginCard({
  onLogin,
  onPendingConfirmation,
  busy,
  message,
}: {
  onLogin: () => void;
  onPendingConfirmation: () => void;
  busy: boolean;
  message: string | null;
}) {
  return (
    <section className="auth-card" aria-labelledby="access-title">
      <div className="auth-card-content">
        <p className="card-kicker">Acceso al juego</p>
        <h2 id="access-title">Entrá para continuar</h2>
        <p>Registrate con tu email o ingresá a tu cuenta.</p>
        {message && (
          <p className="confirmation-success" role="status" aria-live="polite">
            {message}
          </p>
        )}
        <div className="auth-card-actions">
          <button className="primary-button" type="button" onClick={onLogin} disabled={busy}>
            {busy ? 'Abriendo acceso…' : 'Entrar o crear una cuenta'}
          </button>
          <button
            className="text-button"
            type="button"
            onClick={onPendingConfirmation}
            disabled={busy}
          >
            Confirmar una cuenta pendiente
          </button>
        </div>
      </div>
    </section>
  );
}

function PendingConfirmationCard({
  onBack,
  onConfirm,
  onResend,
  busy,
  error,
  message,
  operation,
}: {
  onBack: () => void;
  onConfirm: (email: string, code: string) => void;
  onResend: (email: string) => void;
  busy: boolean;
  error: string | null;
  message: string | null;
  operation: ConfirmationOperation;
}) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');

  return (
    <section className="auth-card confirmation-card" aria-labelledby="confirmation-title">
      <div className="auth-card-content">
        <p className="card-kicker">Confirmación de email</p>
        <h2 id="confirmation-title">Retomá tu cuenta</h2>
        <p>Usá el código que recibiste para confirmar el email con el que te registraste.</p>
        {error && (
          <p id="confirmation-error" className="form-error" role="alert" aria-live="assertive">
            {error}
          </p>
        )}
        {message && (
          <p className="confirmation-success" role="status" aria-live="polite">
            {message}
          </p>
        )}
        <form
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm(email, code);
          }}
        >
          <label htmlFor="pending-email">Email</label>
          <input
            id="pending-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
            disabled={busy}
            aria-describedby={error ? 'confirmation-error' : undefined}
          />
          <label htmlFor="pending-code">Código de confirmación</label>
          <input
            id="pending-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            required
            disabled={busy}
            aria-describedby={error ? 'confirmation-error' : undefined}
          />
          <button className="primary-button" type="submit" disabled={busy}>
            {operation === 'confirm' ? 'Confirmando…' : 'Confirmar email'}
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => onResend(email)}
            disabled={busy || !email.trim()}
          >
            {operation === 'resend' ? 'Reenviando…' : 'Reenviar código'}
          </button>
        </form>
        <button className="text-button" type="button" onClick={onBack} disabled={busy}>
          Volver al ingreso
        </button>
      </div>
    </section>
  );
}

type AccountFocusBoundaryProps = {
  children: ReactNode;
  disabled: boolean;
  focusRef: { current: HTMLElement | null };
  menuRef: { current: HTMLDivElement | null };
};

class AccountFocusBoundary extends Component<
  AccountFocusBoundaryProps,
  Record<string, never>,
  boolean
> {
  // Capture focus before the lock hides or disables the focused account control.
  getSnapshotBeforeUpdate(previousProps: Readonly<AccountFocusBoundaryProps>): boolean {
    if (previousProps.disabled || !this.props.disabled) {
      return false;
    }

    const focusedElement = document.activeElement;
    return (
      focusedElement instanceof Node &&
      this.props.menuRef.current?.contains(focusedElement) === true
    );
  }

  componentDidUpdate(
    _previousProps: Readonly<AccountFocusBoundaryProps>,
    _previousState: Readonly<Record<string, never>>,
    focusWasInsideMenu: boolean,
  ): void {
    if (focusWasInsideMenu) {
      this.props.focusRef.current?.focus();
    }
  }

  render(): ReactNode {
    return this.props.children;
  }
}

function AccountHeader({
  email,
  onLogout,
  disabled,
  homeLinkDisabled,
}: {
  email: string;
  onLogout: () => void;
  disabled: boolean;
  homeLinkDisabled: boolean;
}) {
  const panelId = useId();
  const [menuState, setMenuState] = useState({ disabled, open: false });
  const menuRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (menuState.disabled !== disabled) {
    setMenuState({ disabled, open: false });
  }

  const expanded = menuState.open && !disabled;

  useEffect(() => {
    if (!expanded) {
      return undefined;
    }

    const closeOnOutsideClick = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      setMenuState((current) => ({ ...current, open: false }));
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      setMenuState((current) => ({ ...current, open: false }));
      triggerRef.current?.focus();
    };

    document.addEventListener('click', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('click', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [expanded]);

  return (
    <AccountFocusBoundary disabled={disabled} focusRef={headerRef} menuRef={menuRef}>
      <header ref={headerRef} className="game-header" tabIndex={-1}>
        <AuthBrand linkDisabled={homeLinkDisabled} />
        <div className="account-menu" ref={menuRef}>
          <button
            ref={triggerRef}
            className="account-trigger"
            type="button"
            aria-label="Cuenta"
            aria-controls={panelId}
            aria-expanded={expanded}
            disabled={disabled}
            onClick={() => setMenuState((current) => ({ ...current, open: !current.open }))}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="8" r="3.5" />
              <path d="M5 20c.7-3.4 3-5 7-5s6.3 1.6 7 5" />
            </svg>
          </button>
          <div id={panelId} className="account-panel" hidden={!expanded}>
            <p className="account-email">{email}</p>
            <button
              className="secondary-button"
              type="button"
              onClick={onLogout}
              disabled={disabled}
            >
              Cerrar sesión
            </button>
          </div>
        </div>
      </header>
    </AccountFocusBoundary>
  );
}

function SessionLoadingCard() {
  return (
    <section className="auth-card session-card" aria-labelledby="session-loading-title">
      <div className="auth-card-content">
        <p className="card-kicker">Tu cuenta</p>
        <h2 id="session-loading-title">Comprobando tu sesión…</h2>
        <p>El juego estará disponible cuando termine la comprobación.</p>
        <div className="auth-status" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>Comprobando el acceso…</span>
        </div>
      </div>
    </section>
  );
}

function AuthBrand({ linkDisabled = false }: { linkDisabled?: boolean } = {}) {
  const brand = (
    <>
      <img src="/favicon.svg" width="48" height="48" alt="" />
      <div>
        <p className="auth-brand-tagline">A puro prompt</p>
        <h1>Robot Runner</h1>
      </div>
    </>
  );

  if (linkDisabled) {
    return <div className="auth-brand">{brand}</div>;
  }

  return (
    <a className="auth-brand" href="/" aria-label="Acerca de Robot Runner">
      {brand}
    </a>
  );
}

function ErrorNotice({
  message,
  onRetry,
  retryLabel,
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  return (
    <section className="notice error-notice auth-notice" role="alert" aria-live="assertive">
      <p>{message}</p>
      {onRetry && (
        <button className="secondary-button" type="button" onClick={onRetry}>
          {retryLabel ?? 'Reintentar'}
        </button>
      )}
    </section>
  );
}

export function App({
  authClient,
  draftApi,
  savedRobotApi,
  attemptApi,
  confirmationClient,
  configLoader = loadAuthConfig,
  clientFactory = createAuthClient,
  draftApiFactory = (config, tokenProvider) => createDraftApiClient(config, tokenProvider),
  savedRobotApiFactory = (config, tokenProvider) =>
    createSavedRobotApiClient(config, tokenProvider),
  attemptApiFactory = (config, tokenProvider) => createAttemptApiClient(config, tokenProvider),
  confirmationClientFactory = createDefaultConfirmationClient,
  signupAttribution,
  signupAttributionFactory = createDefaultSignupAttribution,
}: AppProps) {
  const [phase, setPhase] = useState<AppPhase>('loading');
  const [session, setSession] = useState<AuthSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [initializationAttempt, setInitializationAttempt] = useState(0);
  const [hasClient, setHasClient] = useState(Boolean(authClient));
  const [retryAction, setRetryAction] = useState<RetryAction | null>(null);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  const [confirmationBusy, setConfirmationBusy] = useState(false);
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);
  const [confirmationOperation, setConfirmationOperation] = useState<ConfirmationOperation>(null);
  const [renewing, setRenewing] = useState(false);
  const [logoutPrompt, setLogoutPrompt] = useState(false);
  const [logoutChoiceBusy, setLogoutChoiceBusy] = useState(false);
  const [loginDiscardPrompt, setLoginDiscardPrompt] = useState(false);
  const [apiAuthError, setApiAuthError] = useState(false);
  const [editorApi, setEditorApi] = useState<DraftApi | null>(draftApi ?? null);
  const [savedApi, setSavedApi] = useState<SavedRobotApi | null>(savedRobotApi ?? null);
  const [runnerApi, setRunnerApi] = useState<AttemptApi | null>(attemptApi ?? null);
  const [editorConfig, setEditorConfig] = useState<AuthConfig | null>(null);
  const [attemptBusy, setAttemptBusy] = useState(false);
  const [editorReadySubject, setEditorReadySubject] = useState<string | null>(null);
  const clientRef = useRef<AuthClient | null>(authClient ?? null);
  const configRef = useRef<AuthConfig | null>(null);
  const draftApiRef = useRef<DraftApi | null>(draftApi ?? null);
  const savedApiRef = useRef<SavedRobotApi | null>(savedRobotApi ?? null);
  const runnerApiRef = useRef<AttemptApi | null>(attemptApi ?? null);
  const currentSessionRef = useRef<AuthSession | null>(null);
  const accessSnapshotRef = useRef<ApiAccessSnapshot | null>(null);
  const nextAuthContextRef = useRef(0);
  const apiAuthErrorContextRef = useRef<number | undefined>(undefined);
  const editorRef = useRef<RobotEditorHandle | null>(null);
  const attemptWorkspaceRef = useRef<GameWorkspaceHandle | null>(null);
  const logoutPromptHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const loginDiscardHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const logoutIntentIdRef = useRef(0);
  const logoutWaitControllerRef = useRef<AbortController | null>(null);
  const sessionEndRef = useRef(0);
  const draftApiFactoryRef = useRef(draftApiFactory);
  const savedRobotApiFactoryRef = useRef(savedRobotApiFactory);
  const attemptApiFactoryRef = useRef(attemptApiFactory);
  const confirmationRef = useRef<PendingConfirmationClient | null>(confirmationClient ?? null);
  const signupAttributionRef = useRef<SignupAttribution | null>(signupAttribution ?? null);
  const initializationRef = useRef<Promise<AuthSession | null> | null>(null);

  const invalidateLogoutIntent = useCallback((): void => {
    logoutIntentIdRef.current += 1;
    logoutWaitControllerRef.current?.abort();
    logoutWaitControllerRef.current = null;
    setLogoutChoiceBusy(false);
  }, []);

  const applySessionState = useCallback(
    (nextSession: AuthSession | null): void => {
      const previousSession = currentSessionRef.current;
      if (previousSession?.identity.sub !== nextSession?.identity.sub) {
        invalidateLogoutIntent();
        setLogoutPrompt(false);
        setLoginDiscardPrompt(false);
      }
      if (
        previousSession &&
        nextSession &&
        previousSession.identity.sub !== nextSession.identity.sub
      ) {
        clearAttemptRecovery(previousSession.identity.sub);
      }

      if (nextSession === null) {
        accessSnapshotRef.current = null;
        apiAuthErrorContextRef.current = undefined;
        setApiAuthError(false);
      } else {
        const previousSnapshot = accessSnapshotRef.current;
        const sameIdentity =
          previousSession?.identity.sub === nextSession.identity.sub && previousSession !== null;
        const tokenChanged = previousSnapshot?.accessToken !== nextSession.user.access_token;
        if (!sameIdentity || !previousSnapshot || tokenChanged) {
          const nextSnapshot: ApiAccessSnapshot = {
            accessToken: nextSession.user.access_token,
            authContext: ++nextAuthContextRef.current,
          };
          accessSnapshotRef.current = nextSnapshot;
          if (apiAuthErrorContextRef.current !== nextSnapshot.authContext) {
            apiAuthErrorContextRef.current = undefined;
            setApiAuthError(false);
          }
        }
      }
      currentSessionRef.current = nextSession;
      setSession(nextSession);
    },
    [invalidateLogoutIntent],
  );

  useEffect(() => {
    if (logoutPrompt) logoutPromptHeadingRef.current?.focus();
  }, [logoutPrompt]);

  useEffect(() => {
    if (loginDiscardPrompt) loginDiscardHeadingRef.current?.focus();
  }, [loginDiscardPrompt]);

  const handleEditorAvailabilityChange = useCallback((available: boolean): void => {
    setEditorReadySubject(available ? (currentSessionRef.current?.identity.sub ?? null) : null);
  }, []);

  useEffect(() => {
    prewarmSignupAttribution(signupAttributionRef);
  }, []);

  useEffect(() => {
    let active = true;
    const authCallbackReturn = isAuthCallbackLocation();
    if (!initializationRef.current) {
      initializationRef.current = (async (): Promise<AuthSession | null> => {
        let client = clientRef.current;
        if (!client) {
          const config = await configLoader();
          configRef.current = config;
          setEditorConfig(config);
          prepareSignupAttribution(signupAttributionRef, signupAttributionFactory, config);
          const nextClient = clientFactory(config);
          const nextConfirmationClient =
            confirmationRef.current ?? confirmationClientFactory(config);
          clientRef.current = nextClient;
          confirmationRef.current = nextConfirmationClient;
          client = nextClient;
          draftApiRef.current ??= draftApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setEditorApi(draftApiRef.current);
          savedApiRef.current ??= savedRobotApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setSavedApi(savedApiRef.current);
          runnerApiRef.current ??= attemptApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setRunnerApi(runnerApiRef.current);
        } else if (!configRef.current && (draftApiRef.current || configLoader !== loadAuthConfig)) {
          const config = await configLoader();
          configRef.current = config;
          setEditorConfig(config);
          prepareSignupAttribution(signupAttributionRef, signupAttributionFactory, config);
          draftApiRef.current ??= draftApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setEditorApi(draftApiRef.current);
          savedApiRef.current ??= savedRobotApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setSavedApi(savedApiRef.current);
          runnerApiRef.current ??= attemptApiFactoryRef.current(
            config,
            () => accessSnapshotRef.current ?? '',
          );
          setRunnerApi(runnerApiRef.current);
        }
        setHasClient(true);
        const initializedSession = await client.initialize();
        startPublicAnalyticsSafely();
        prewarmSignupAttribution(signupAttributionRef);
        if (authCallbackReturn && initializedSession) {
          claimSignupAttribution(signupAttributionRef, initializedSession);
        }
        return initializedSession;
      })();
    }
    void initializationRef.current
      .then((initializedSession) => {
        if (!active) {
          return;
        }
        applySessionState(initializedSession);
        setRenewing(false);
        setPhase(initializedSession ? 'account' : 'visitor');
        setError(null);
        setRetryAction(null);
      })
      .catch((initializationError: unknown) => {
        if (!active) {
          return;
        }
        if (
          initializationError instanceof AuthFailure &&
          initializationError.code === 'callback' &&
          !isTransientCallbackFailure(initializationError)
        ) {
          discardSignupAttribution(signupAttributionRef);
        }
        setError(errorMessage(initializationError));
        setRetryAction(retryActionForError(initializationError, clientRef.current !== null));
        setPhase('error');
      })
      .finally(() => {
        startPublicAnalyticsSafely();
        prewarmSignupAttribution(signupAttributionRef);
      });
    return () => {
      active = false;
    };
  }, [
    applySessionState,
    clientFactory,
    configLoader,
    confirmationClientFactory,
    initializationAttempt,
    signupAttributionFactory,
  ]);

  useEffect(() => {
    const expiresAt = session?.user.expires_at;
    const client = clientRef.current;
    if (phase !== 'account' || !expiresAt || !client) {
      return undefined;
    }

    const delay = Math.max(1, expiresAt * 1000 - Date.now());
    const timer = window.setTimeout(() => {
      const sessionEnd = sessionEndRef.current;
      setRenewing(true);
      setError(null);
      setPhase('loading');
      void client
        .initialize()
        .then((renewedSession) => {
          if (
            sessionEndRef.current !== sessionEnd ||
            currentSessionRef.current?.identity.sub !== session.identity.sub
          ) {
            return;
          }
          const sameIdentity =
            renewedSession !== null && renewedSession.identity.sub === session.identity.sub;
          if (renewedSession && !sameIdentity) {
            clearAttemptRecovery(session.identity.sub);
          }
          if (renewedSession === null) {
            if (!editorRef.current) {
              applySessionState(null);
              setRenewing(false);
              setPhase('visitor');
              setRetryAction(null);
              return;
            }
            // Keep the known identity and editor mounted, but paused, until the person chooses
            // whether to discard the local draft and sign in again.
            apiAuthErrorContextRef.current = accessSnapshotRef.current?.authContext;
            setApiAuthError(true);
            setRenewing(false);
            setError(null);
            setRetryAction('login');
            setPhase('error');
            return;
          }
          const nextSession = sameIdentity ? renewedSession : null;
          applySessionState(nextSession);
          setRenewing(false);
          setPhase(sameIdentity ? 'account' : 'visitor');
          setRetryAction(null);
        })
        .catch((renewalError: unknown) => {
          if (
            sessionEndRef.current !== sessionEnd ||
            currentSessionRef.current?.identity.sub !== session.identity.sub
          ) {
            return;
          }
          setError(errorMessage(renewalError));
          setRetryAction(retryActionForError(renewalError, true));
          setRenewing(true);
          setPhase('error');
        });
    }, delay);

    return () => window.clearTimeout(timer);
  }, [applySessionState, phase, session?.identity.sub, session?.user.expires_at]);

  const startLogin = async (retry = false): Promise<void> => {
    const client = clientRef.current;
    if (!client) {
      setError('La configuración de acceso todavía no está lista.');
      setRetryAction('config');
      setPhase('error');
      return;
    }
    try {
      signupAttributionRef.current?.beginLogin(retry);
    } catch {
      // Analytics is an optional attribution aid. Never make auth depend on it.
    }
    const loginContext = ++sessionEndRef.current;
    setRenewing(false);
    setError(null);
    setPhase('signing-in');
    setRetryAction(null);
    try {
      await client.beginLogin();
    } catch (loginError) {
      if (sessionEndRef.current !== loginContext) return;
      setError(errorMessage(loginError));
      setRetryAction('login');
      setPhase('error');
    }
  };

  const beginLogin = async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) {
      setError('La configuración de acceso todavía no está lista.');
      setRetryAction('config');
      setPhase('error');
      return;
    }

    invalidateLogoutIntent();
    setLogoutPrompt(false);
    if (editorRef.current?.hasUnconfirmedChanges()) {
      setLoginDiscardPrompt(true);
      return;
    }
    setLoginDiscardPrompt(false);
    await startLogin(phase === 'error' && retryAction === 'login');
  };

  const discardAndBeginLogin = (): void => {
    invalidateLogoutIntent();
    setLogoutPrompt(false);
    setLoginDiscardPrompt(false);
    editorRef.current?.discardPending();
    void startLogin();
  };

  const showPendingConfirmation = () => {
    setConfirmationError(null);
    setConfirmationMessage(null);
    setPhase('pending-confirmation');
  };

  const ensureConfirmationClient = async (): Promise<PendingConfirmationClient | null> => {
    if (confirmationRef.current) {
      return confirmationRef.current;
    }
    try {
      const config = await configLoader();
      const nextClient = confirmationClientFactory(config);
      confirmationRef.current = nextClient;
      return nextClient;
    } catch (configurationError) {
      setConfirmationError(errorMessage(configurationError));
      return null;
    }
  };

  const confirmPending = async (email: string, code: string) => {
    setConfirmationError(null);
    setConfirmationMessage(null);
    setConfirmationBusy(true);
    setConfirmationOperation('confirm');
    const client = await ensureConfirmationClient();
    if (!client) {
      setConfirmationBusy(false);
      setConfirmationOperation(null);
      return;
    }
    try {
      // Capture the anonymous origin before ConfirmSignUp reaches Cognito. A successful
      // confirmation is followed by managed login; transient code/network failures retain it.
      beginSignupAttribution(signupAttributionRef, 'direct');
      await client.confirm(email, code);
      armDirectSignupHandoff(signupAttributionRef);
      setConfirmationMessage('Email confirmado. Ahora ingresá para continuar.');
      setPhase('visitor');
    } catch (confirmationFailure) {
      if (
        confirmationFailure instanceof ConfirmationFailure &&
        (confirmationFailure.code === 'account' || confirmationFailure.code === 'configuration')
      ) {
        discardSignupAttribution(signupAttributionRef);
      }
      setConfirmationError(confirmationErrorMessage(confirmationFailure));
    } finally {
      setConfirmationBusy(false);
      setConfirmationOperation(null);
    }
  };

  const resendPending = async (email: string) => {
    setConfirmationError(null);
    setConfirmationMessage(null);
    setConfirmationBusy(true);
    setConfirmationOperation('resend');
    const client = await ensureConfirmationClient();
    if (!client) {
      setConfirmationBusy(false);
      setConfirmationOperation(null);
      return;
    }
    try {
      await client.resend(email);
      setConfirmationMessage(
        'Te enviamos un nuevo código. Usá ese código para confirmar tu email.',
      );
    } catch (confirmationFailure) {
      setConfirmationError(confirmationErrorMessage(confirmationFailure));
    } finally {
      setConfirmationBusy(false);
      setConfirmationOperation(null);
    }
  };

  const performLogout = async () => {
    discardSignupAttribution(signupAttributionRef);
    invalidateLogoutIntent();
    sessionEndRef.current += 1;
    if (session) {
      clearAttemptRecovery(session.identity.sub);
    }
    const client = clientRef.current;
    applySessionState(null);
    setRenewing(false);
    setLogoutPrompt(false);
    setLoginDiscardPrompt(false);
    if (!client) {
      setPhase('visitor');
      return;
    }
    setError(null);
    setPhase('logging-out');
    try {
      await client.logout();
      setRetryAction(null);
      setPhase('visitor');
    } catch (logoutError) {
      applySessionState(null);
      setError(errorMessage(logoutError));
      setRetryAction('logout');
      setPhase('error');
    }
  };

  const logout = () => {
    if (attemptBusy) {
      return;
    }
    setLoginDiscardPrompt(false);
    if (editorRef.current?.hasUnconfirmedChanges()) {
      setLogoutPrompt(true);
      return;
    }
    void performLogout();
  };

  const startAttempt = () => {
    invalidateLogoutIntent();
    setLogoutPrompt(false);
    setLoginDiscardPrompt(false);
    attemptWorkspaceRef.current?.start();
  };

  const waitAndLogout = async () => {
    if (logoutWaitControllerRef.current) return;
    const intentId = ++logoutIntentIdRef.current;
    const intentSessionSub = session?.identity.sub;
    const controller = new AbortController();
    logoutWaitControllerRef.current = controller;
    setLogoutChoiceBusy(true);
    try {
      const confirmed = await editorRef.current?.waitForConfirmed(controller.signal);
      if (
        logoutIntentIdRef.current !== intentId ||
        controller.signal.aborted ||
        currentSessionRef.current?.identity.sub !== intentSessionSub
      ) {
        return;
      }
      if (!confirmed) {
        logoutWaitControllerRef.current = null;
        setLogoutChoiceBusy(false);
        return;
      }
      logoutWaitControllerRef.current = null;
      setLogoutChoiceBusy(false);
      await performLogout();
    } catch {
      if (logoutIntentIdRef.current === intentId) {
        logoutWaitControllerRef.current = null;
        setLogoutChoiceBusy(false);
      }
    }
  };

  const discardAndLogout = () => {
    invalidateLogoutIntent();
    setLoginDiscardPrompt(false);
    editorRef.current?.discardPending();
    void performLogout();
  };

  const continueEditing = (): void => {
    invalidateLogoutIntent();
    setLogoutPrompt(false);
    attemptWorkspaceRef.current?.returnToEditor();
  };

  const cancelLoginDiscard = (): void => {
    setLoginDiscardPrompt(false);
    attemptWorkspaceRef.current?.returnToEditor();
  };

  const restoreSession = async () => {
    const sessionEnd = sessionEndRef.current;
    const client = clientRef.current;
    const previous = currentSessionRef.current;
    if (!client) {
      setRetryAction('config');
      setPhase('error');
      setError('La configuración de acceso todavía no está lista.');
      return;
    }
    if (!renewing) {
      applySessionState(null);
    }
    setError(null);
    setPhase('loading');
    try {
      const restoredSession = await client.initialize();
      if (sessionEndRef.current !== sessionEnd) {
        return;
      }
      const sameIdentity =
        restoredSession !== null &&
        (previous === null || restoredSession.identity.sub === previous.identity.sub);
      if (restoredSession && sameIdentity) {
        claimSignupAttribution(signupAttributionRef, restoredSession);
      }
      applySessionState(sameIdentity ? restoredSession : null);
      setRenewing(false);
      setRetryAction(null);
      setPhase(sameIdentity ? 'account' : 'visitor');
    } catch (restoreError) {
      if (sessionEndRef.current !== sessionEnd) {
        return;
      }
      setError(errorMessage(restoreError));
      setRetryAction(retryActionForError(restoreError, true));
      setPhase('error');
    }
  };

  const handleAttemptBusyChange = useCallback((busy: boolean): void => {
    setAttemptBusy(busy);
    if (!busy) {
      editorRef.current?.releaseAttemptLock();
    }
  }, []);

  const handleApiAuthRequired = useCallback<ApiAuthRequired>((authContext): boolean => {
    const currentSession = currentSessionRef.current;
    const currentSnapshot = accessSnapshotRef.current;
    if (!currentSession || !currentSnapshot) {
      return false;
    }
    if (authContext !== undefined && authContext !== currentSnapshot.authContext) {
      return false;
    }
    apiAuthErrorContextRef.current = currentSnapshot.authContext;
    setApiAuthError(true);
    return true;
  }, []);

  const accountDisabled = attemptBusy || renewing;
  const accessState: 'ready' | 'checking' | 'required' = apiAuthError
    ? 'required'
    : phase === 'account' && !renewing
      ? 'ready'
      : 'checking';
  return (
    <main className={`shell${session ? ' shell-authenticated' : ' shell-auth'}`}>
      {session ? (
        <AccountHeader
          email={session.identity.email}
          onLogout={logout}
          disabled={accountDisabled}
          homeLinkDisabled={attemptBusy}
        />
      ) : (
        <header className="auth-header">
          <AuthBrand />
        </header>
      )}

      {phase === 'loading' && !session && (
        <section className="notice auth-notice" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Comprobando tu sesión…</p>
        </section>
      )}
      {phase === 'loading' && session && <SessionLoadingCard />}

      {phase === 'visitor' && (
        <LoginCard
          onLogin={() => void beginLogin()}
          onPendingConfirmation={showPendingConfirmation}
          busy={false}
          message={confirmationMessage}
        />
      )}
      {phase === 'signing-in' && (
        <LoginCard
          onLogin={() => void beginLogin()}
          onPendingConfirmation={showPendingConfirmation}
          busy
          message={confirmationMessage}
        />
      )}
      {phase === 'pending-confirmation' && (
        <PendingConfirmationCard
          onBack={() => {
            setConfirmationError(null);
            setConfirmationMessage(null);
            setPhase('visitor');
          }}
          onConfirm={(email, code) => void confirmPending(email, code)}
          onResend={(email) => void resendPending(email)}
          busy={confirmationBusy}
          error={confirmationError}
          message={confirmationMessage}
          operation={confirmationOperation}
        />
      )}
      {session &&
        (phase === 'account' ||
          phase === 'loading' ||
          phase === 'error' ||
          phase === 'signing-in') && (
          <>
            {editorApi &&
              editorConfig &&
              session.user.scopes.includes(editorConfig.apiScope) &&
              (runnerApi ? (
                <GameWorkspace
                  ref={attemptWorkspaceRef}
                  attemptApi={runnerApi}
                  draftApi={editorApi}
                  savedRobotApi={savedApi}
                  editor={editorRef}
                  session={session}
                  configurationAvailable={editorReadySubject === session.identity.sub}
                  accessState={accessState}
                  authPaused={renewing || phase !== 'account' || apiAuthError}
                  onBusyChange={handleAttemptBusyChange}
                  onAuthRequired={handleApiAuthRequired}
                  onTry={startAttempt}
                  onConfigurationAvailabilityChange={handleEditorAvailabilityChange}
                />
              ) : (
                <div className="preparation-layout">
                  <div className="notice" role="status">
                    <h2>Prepará tu robot</h2>
                    <p>La actividad estará disponible cuando se conecte el servicio de partidas.</p>
                  </div>
                </div>
              ))}
            {editorApi && editorConfig && !session.user.scopes.includes(editorConfig.apiScope) && (
              <section className="notice error-notice" role="alert">
                <p>Para guardar tu robot, necesitás volver a ingresar con tu cuenta.</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void beginLogin()}
                >
                  Volver a ingresar
                </button>
              </section>
            )}
            {apiAuthError && (
              <section className="notice error-notice" role="alert">
                <p>
                  La sesión dejó de tener acceso a esta cuenta. Volvé a ingresar para continuar.
                </p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void beginLogin()}
                >
                  Volver a ingresar
                </button>
              </section>
            )}
          </>
        )}
      {logoutPrompt && session && (
        <section
          className="notice logout-prompt"
          role="alert"
          aria-labelledby="logout-prompt-title"
        >
          <div>
            <h2 id="logout-prompt-title" ref={logoutPromptHeadingRef} tabIndex={-1}>
              Tenés cambios sin confirmar
            </h2>
            <p>
              Elegí si querés seguir editando, esperar la confirmación del guardado o descartar los
              cambios locales antes de cerrar sesión. Una escritura que ya salió puede haberse
              guardado; al descartar se pierden los cambios locales pendientes.
            </p>
            {accessState === 'required' && (
              <p role="status">
                El acceso fue rechazado. Volvé a ingresar para continuar o descartá los cambios
                locales.
              </p>
            )}
          </div>
          <div className="editor-actions">
            {accessState !== 'required' && (
              <button
                className="primary-button"
                type="button"
                onClick={() => void waitAndLogout()}
                disabled={logoutChoiceBusy}
              >
                {logoutChoiceBusy ? 'Esperando guardado…' : 'Esperar guardado y salir'}
              </button>
            )}
            <button className="secondary-button" type="button" onClick={continueEditing}>
              Seguir editando
            </button>
            <button className="text-button" type="button" onClick={discardAndLogout}>
              Descartar cambios locales y salir
            </button>
          </div>
        </section>
      )}
      {loginDiscardPrompt && session && (
        <section
          className="notice logout-prompt"
          role="alert"
          aria-labelledby="login-discard-title"
        >
          <div>
            <h2 id="login-discard-title" ref={loginDiscardHeadingRef} tabIndex={-1}>
              Tenés cambios sin confirmar
            </h2>
            <p>
              Al volver a ingresar se va a cargar la última configuración confirmada. Si seguís, se
              descartan los cambios locales que todavía no se confirmaron.
            </p>
          </div>
          <div className="editor-actions">
            <button className="secondary-button" type="button" onClick={cancelLoginDiscard}>
              Cancelar
            </button>
            <button className="primary-button" type="button" onClick={discardAndBeginLogin}>
              Ingresar y descartar cambios sin confirmar
            </button>
          </div>
        </section>
      )}
      {phase === 'logging-out' && session === null && (
        <section className="notice auth-notice" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Cerrando tu sesión…</p>
        </section>
      )}
      {phase === 'error' && error && (
        <ErrorNotice
          message={error}
          onRetry={() => {
            if (retryAction === 'config') {
              initializationRef.current = null;
              setError(null);
              setPhase('loading');
              setInitializationAttempt((attempt) => attempt + 1);
            } else if (retryAction === 'restore') {
              void restoreSession();
            } else if (retryAction === 'logout') {
              void logout();
            } else {
              void beginLogin();
            }
          }}
          retryLabel={retryLabel(retryAction, hasClient)}
        />
      )}

      <p className="status" role="status">
        {apiAuthError
          ? 'La sesión necesita volver a validarse antes de continuar.'
          : phase === 'account'
            ? 'Tu cuenta está confirmada y la sesión es válida.'
            : 'El acceso, la confirmación y la recuperación se realizan en una página segura.'}
      </p>
      {!attemptBusy && (
        <footer className="game-footer">
          <a href="https://guilleojeda.com/" referrerPolicy="origin">
            Guille Ojeda
          </a>
          <a href="/privacidad">Privacidad</a>
          <a href="mailto:contacto@guilleojeda.com">Contacto</a>
        </footer>
      )}
    </main>
  );
}

function retryActionForError(error: unknown, hasClient: boolean): RetryAction {
  if (!hasClient) {
    return 'config';
  }
  return error instanceof AuthFailure && error.code === 'callback' ? 'login' : 'restore';
}

function retryLabel(action: RetryAction | null, hasClient: boolean): string {
  if (action === 'config' || !hasClient) {
    return 'Reintentar';
  }
  if (action === 'restore') {
    return 'Revalidar sesión';
  }
  if (action === 'logout') {
    return 'Completar cierre remoto';
  }
  return 'Volver a entrar';
}
