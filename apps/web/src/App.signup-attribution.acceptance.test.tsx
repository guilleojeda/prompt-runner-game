// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { User } from 'oidc-client-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.js';
import { AuthFailure, type AuthClient, type AuthSession } from './auth.js';
import {
  createSignupAttribution,
  SIGNUP_INTENT_STORAGE_KEY,
  type SignupAnalyticsTag,
} from './signup-attribution.js';

const config = {
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_test',
  clientId: 'client-public',
  domain: 'https://prompt-runner.auth.us-east-1.amazoncognito.com',
  redirectUri: 'https://robotrunner.guilleojeda.com/jugar',
  logoutUri: 'https://robotrunner.guilleojeda.com/',
  apiBaseUrl: 'https://api.example.test/',
  apiScope: 'prompt-runner/robot',
} as const;

function session(): AuthSession {
  return {
    identity: { sub: 'subject-a', email: 'a@example.com' },
    user: new User({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      token_type: 'Bearer',
      scope: 'openid email prompt-runner/robot',
      session_state: null,
      profile: {
        iss: config.issuer,
        aud: config.clientId,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: 'subject-a',
        email: 'a@example.com',
      },
      expires_at: Math.floor(Date.now() / 1000) + 600,
    }),
  };
}

function analytics(): SignupAnalyticsTag {
  return {
    getClientId: vi.fn().mockResolvedValue('client-1'),
    getSessionId: vi.fn().mockResolvedValue('session-1'),
    signUp: vi.fn(),
  };
}

function auth(overrides: Partial<AuthClient> = {}): AuthClient {
  return {
    initialize: vi.fn().mockResolvedValue(null),
    beginLogin: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('managed auth signup bridge', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('records the anonymous origin before the visible managed login action', async () => {
    const tag = analytics();
    const attribution = createSignupAttribution({ analytics: tag, apiBaseUrl: config.apiBaseUrl });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const authClient = auth();
    render(<App authClient={authClient} signupAttribution={attribution} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Entrar o crear una cuenta' }));

    await waitFor(() => expect(authClient.beginLogin).toHaveBeenCalledOnce());
    expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).not.toBeNull();
  });

  it('records the origin before direct ConfirmSignUp and preserves it for the following login', async () => {
    const tag = analytics();
    const attribution = createSignupAttribution({ analytics: tag, apiBaseUrl: config.apiBaseUrl });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmationClient = {
      confirm: vi.fn(async () => {
        expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).not.toBeNull();
      }),
      resend: vi.fn().mockResolvedValue(undefined),
    };
    const authClient = auth();

    render(
      <App
        authClient={authClient}
        confirmationClient={confirmationClient}
        signupAttribution={attribution}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Confirmar una cuenta pendiente' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), {
      target: { value: 'new@example.com' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Código de confirmación' }), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar email' }));

    await screen.findByText('Email confirmado. Ahora ingresá para continuar.');
    const handoffMarker = window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY);
    expect(handoffMarker).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Entrar o crear una cuenta' }));
    await waitFor(() => expect(authClient.beginLogin).toHaveBeenCalledOnce());
    expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBe(handoffMarker);
  });

  it('claims only a successful managed callback and does not block its authenticated render', async () => {
    const tag = analytics();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics: tag,
      fetch: fetchImpl,
      apiBaseUrl: config.apiBaseUrl,
    });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    window.history.replaceState({}, '', '/jugar?code=callback&state=state');

    render(
      <App
        authClient={auth({ initialize: vi.fn().mockResolvedValue(session()) })}
        signupAttribution={attribution}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Cuenta' })).toBeTruthy();
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await waitFor(() => expect(tag.signUp).toHaveBeenCalledOnce());
  });

  it('discards the pending marker as soon as the user logs out', async () => {
    const tag = analytics();
    const attribution = createSignupAttribution({ analytics: tag, apiBaseUrl: config.apiBaseUrl });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();

    render(
      <App
        authClient={auth({ initialize: vi.fn().mockResolvedValue(session()) })}
        signupAttribution={attribution}
      />,
    );
    await screen.findByRole('button', { name: 'Cuenta' });
    fireEvent.click(screen.getByRole('button', { name: 'Cuenta' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cerrar sesión' }));

    await waitFor(() =>
      expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull(),
    );
  });

  it('discards a callback marker after a non-transient callback rejection', async () => {
    const tag = analytics();
    const attribution = createSignupAttribution({ analytics: tag, apiBaseUrl: config.apiBaseUrl });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    window.history.replaceState({}, '', '/jugar?code=invalid&state=state');

    render(
      <App
        authClient={auth({
          initialize: vi.fn().mockRejectedValue(new AuthFailure('callback', 'callback rejected')),
        })}
        signupAttribution={attribution}
      />,
    );

    await screen.findByRole('alert');
    expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull();
  });

  it('preserves the marker through a transient callback failure for an approved retry', async () => {
    const tag = analytics();
    const attribution = createSignupAttribution({ analytics: tag, apiBaseUrl: config.apiBaseUrl });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    window.history.replaceState({}, '', '/jugar?code=temporary&state=state');

    render(
      <App
        authClient={auth({
          initialize: vi.fn().mockRejectedValue(
            new AuthFailure('callback', 'temporary callback failure', {
              cause: new TypeError('Failed to fetch'),
            }),
          ),
        })}
        signupAttribution={attribution}
      />,
    );

    await screen.findByRole('alert');
    expect(window.sessionStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).not.toBeNull();
  });

  it('claims a marker when the approved transient restore retry completes the callback', async () => {
    const tag = analytics();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics: tag,
      fetch: fetchImpl,
      apiBaseUrl: config.apiBaseUrl,
    });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    window.history.replaceState({}, '', '/jugar?code=temporary&state=state');
    const authClient = auth({
      initialize: vi
        .fn()
        .mockRejectedValueOnce(new AuthFailure('network', 'temporary failure'))
        .mockResolvedValueOnce(session()),
    });

    render(<App authClient={authClient} signupAttribution={attribution} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Revalidar sesión' }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await waitFor(() => expect(tag.signUp).toHaveBeenCalledOnce());
  });

  it('does not claim a refresh or ordinary restored session without a callback return', async () => {
    const tag = analytics();
    const fetchImpl = vi.fn();
    const attribution = createSignupAttribution({
      analytics: tag,
      fetch: fetchImpl,
      apiBaseUrl: config.apiBaseUrl,
    });
    attribution.prewarm();
    await waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));

    render(
      <App
        authClient={auth({ initialize: vi.fn().mockResolvedValue(session()) })}
        signupAttribution={attribution}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Cuenta' })).toBeTruthy();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(tag.signUp).not.toHaveBeenCalled();
  });
});
