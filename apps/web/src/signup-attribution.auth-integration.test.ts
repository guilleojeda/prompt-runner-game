// @vitest-environment jsdom

import { UserManager, WebStorageStateStore, type INavigator } from 'oidc-client-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CognitoAuthClient, type AuthConfig, type AuthSession } from './auth.js';
import { createSignupAttribution, type SignupAnalyticsTag } from './signup-attribution.js';

const config: AuthConfig = {
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_test',
  clientId: 'client-public',
  domain: 'https://prompt-runner.auth.us-east-1.amazoncognito.com',
  redirectUri: 'https://robotrunner.guilleojeda.com/jugar',
  logoutUri: 'https://robotrunner.guilleojeda.com/',
  apiBaseUrl: 'https://api.example.test/',
  apiScope: 'prompt-runner/robot',
};

const metadata = {
  issuer: config.issuer,
  authorization_endpoint: `${config.domain}/oauth2/authorize`,
  token_endpoint: `${config.domain}/oauth2/token`,
  userinfo_endpoint: `${config.domain}/oauth2/userInfo`,
  revocation_endpoint: `${config.domain}/oauth2/revoke`,
};

function unsignedJwt(payload: unknown): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`;
}

function tokenResponse(code: string, nonce: string): Response {
  return new Response(
    JSON.stringify({
      access_token: `${code}-token`,
      refresh_token: `${code}-refresh-token`,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: unsignedJwt({
        iss: config.issuer,
        aud: config.clientId,
        sub: 'subject-a',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
        nonce,
      }),
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
}

function analytics(): SignupAnalyticsTag {
  return {
    getClientId: vi.fn().mockResolvedValue('client-1'),
    getSessionId: vi.fn().mockResolvedValue('session-1'),
    signUp: vi.fn(),
  };
}

describe('signup attribution with the real managed auth client', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the marker through a real callback user-info retry, then claims once', async () => {
    const redirects: URL[] = [];
    const navigator: INavigator = {
      prepare: async () => ({
        navigate: async ({ url }) => {
          redirects.push(new URL(url));
          return { url };
        },
        close: () => undefined,
      }),
      callback: async () => undefined,
    };
    let failUserInfo = true;
    const providerFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === metadata.token_endpoint) {
        const params = new URLSearchParams(String(init?.body));
        return tokenResponse(
          params.get('code') ?? 'callback',
          redirects.at(-1)!.searchParams.get('nonce') ?? '',
        );
      }
      if (url === metadata.userinfo_endpoint) {
        if (failUserInfo) {
          failUserInfo = false;
          throw new TypeError('Failed to fetch');
        }
        return new Response(
          JSON.stringify({ sub: 'subject-a', email: 'a@example.com', email_verified: true }),
        );
      }
      throw new Error(`Unexpected provider request ${url}`);
    });
    const manager = new UserManager(
      {
        authority: config.issuer,
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        scope: `openid email ${config.apiScope}`,
        stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
        userStore: new WebStorageStateStore({ store: window.sessionStorage }),
        automaticSilentRenew: false,
        monitorSession: false,
        filterProtocolClaims: ['nbf', 'jti', 'auth_time', 'acr', 'amr', 'at_hash'],
        metadata,
      },
      navigator,
    );
    const location = { href: config.redirectUri, assign: vi.fn() } as unknown as Location;
    const auth = new CognitoAuthClient(config, {
      userManager: manager,
      storage: window.sessionStorage,
      location,
      redirectNavigator: navigator,
    });
    const tag = analytics();
    const claimFetch = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics: tag,
      fetch: claimFetch,
      apiBaseUrl: config.apiBaseUrl,
    });
    attribution.prewarm();
    await vi.waitFor(() => expect(tag.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();

    await auth.beginLogin();
    const request = redirects.at(-1)!;
    const callbackUrl = `${config.redirectUri}?code=callback&state=${request.searchParams.get('state')}`;
    await expect(auth.initialize(callbackUrl)).rejects.toMatchObject({ code: 'network' });
    const restored: AuthSession | null = await auth.initialize();
    expect(restored?.identity.sub).toBe('subject-a');

    await attribution.claim({ accessToken: restored!.user.access_token });
    expect(claimFetch).toHaveBeenCalledOnce();
    expect(tag.signUp).toHaveBeenCalledOnce();
    expect(providerFetch).toHaveBeenCalled();
  });
});
