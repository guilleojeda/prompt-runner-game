// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserSignupAnalyticsTag,
  createSignupAttribution,
  type SignupAnalyticsTag,
} from './signup-attribution.js';

const NOW = 1_800_000_000_000;

function tag(context: { clientId?: string; sessionId?: string } = {}): SignupAnalyticsTag {
  return {
    getClientId: vi.fn().mockResolvedValue(context.clientId ?? 'client-1'),
    getSessionId: vi.fn().mockResolvedValue(context.sessionId ?? 'session-1'),
    signUp: vi.fn(),
  };
}

describe('verified signup attribution acceptance', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    delete (window as unknown as { gtag?: unknown }).gtag;
    delete (window as unknown as Record<string, unknown>)['ga-disable-G-M21388WDVP'];
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the public gtag surface asynchronously and sends only the approved event', async () => {
    const gtag = vi.fn((...args: unknown[]) => {
      const callback = args[3];
      if (typeof callback === 'function') {
        callback(args[2] === 'client_id' ? 'client-1' : 1234567890);
      }
    });
    vi.stubGlobal('window', {
      location: new URL('https://robotrunner.guilleojeda.com/jugar'),
      gtag,
    });
    const script = document.createElement('script');
    script.id = 'prompt-runner-google-tag';
    document.head.appendChild(script);
    document.documentElement.lang = 'es-AR';

    const analytics = createBrowserSignupAnalyticsTag();
    await expect(analytics.getClientId()).resolves.toBe('client-1');
    await expect(analytics.getSessionId()).resolves.toBe('1234567890');
    analytics.signUp();

    expect(gtag).toHaveBeenLastCalledWith('event', 'sign_up', { content_language: 'es' });
  });

  it('honors the public analytics disable controls', async () => {
    const gtag = vi.fn();
    vi.stubGlobal('window', {
      location: new URL('https://robotrunner.guilleojeda.com/jugar'),
      gtag,
    });
    const script = document.createElement('script');
    script.id = 'prompt-runner-google-tag';
    document.head.appendChild(script);
    (window as unknown as Record<string, unknown>)['ga-disable-G-M21388WDVP'] = true;

    const analytics = createBrowserSignupAnalyticsTag();
    await expect(analytics.getClientId()).resolves.toBeNull();
    analytics.signUp();

    expect(gtag).not.toHaveBeenCalled();
  });

  it('does not touch a pre-existing gtag outside the production route or without the dedicated tag', async () => {
    const gtag = vi.fn();
    vi.stubGlobal('window', {
      location: new URL('http://localhost:5173/jugar'),
      gtag,
    });

    const analytics = createBrowserSignupAnalyticsTag();
    await expect(analytics.getClientId()).resolves.toBeNull();
    await expect(analytics.getSessionId()).resolves.toBeNull();
    analytics.signUp();

    expect(gtag).not.toHaveBeenCalled();
  });

  it('prewarms anonymous context without making login wait and records a bounded intent', async () => {
    const analytics = tag();
    const attribution = createSignupAttribution({ analytics, now: () => NOW });

    attribution.prewarm();
    attribution.begin();

    expect(window.sessionStorage.length).toBe(0);
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();

    const marker = JSON.parse(
      window.sessionStorage.getItem('prompt-runner.analytics.signup-intent') ?? 'null',
    ) as Record<string, unknown>;
    expect(marker).toMatchObject({ clientId: 'client-1', sessionId: 'session-1', startedAt: NOW });
    expect(typeof marker.generation).toBe('string');
  });

  it('claims once only after a valid callback and matching anonymous session', async () => {
    const analytics = tag();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics,
      fetch: fetchImpl,
      now: () => NOW,
      apiBaseUrl: 'https://api.example.test',
    });
    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();

    const accessToken = `header.${'x'.repeat(2_000)}.signature`;
    void attribution.claim({ accessToken });
    void attribution.claim({ accessToken });
    await vi.waitFor(() => expect(analytics.signUp).toHaveBeenCalledOnce());

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.test/analytics/signup-claim',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: `Bearer ${accessToken}` }),
        body: JSON.stringify({ startedAt: NOW }),
      }),
    );
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBeNull();
  });

  it('replaces a prior ordinary marker for a fresh login but preserves approved retry and direct handoff', async () => {
    const analytics = tag();
    let now = NOW;
    const attribution = createSignupAttribution({ analytics, now: () => now });
    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const prior = JSON.stringify({
      generation: 'prior-unclaimed',
      startedAt: NOW,
      clientId: 'client-1',
      sessionId: 'session-1',
      flow: 'ordinary',
    });
    window.sessionStorage.setItem('prompt-runner.analytics.signup-intent', prior);

    now += 1_000;
    attribution.beginLogin();
    const fresh = window.sessionStorage.getItem('prompt-runner.analytics.signup-intent');
    expect(fresh).not.toBe(prior);
    expect(JSON.parse(fresh ?? '{}')).toMatchObject({ startedAt: NOW + 1_000, flow: 'ordinary' });

    now += 1_000;
    attribution.beginLogin(true);
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBe(fresh);

    now += 1_000;
    attribution.begin('direct');
    const direct = window.sessionStorage.getItem('prompt-runner.analytics.signup-intent');
    expect(JSON.parse(direct ?? '{}')).toMatchObject({ startedAt: NOW + 3_000, flow: 'direct' });
    attribution.armDirectHandoff();
    attribution.beginLogin();
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBe(direct);
    attribution.beginLogin(true);
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBe(direct);

    const reloaded = createSignupAttribution({ analytics, now: () => now });
    reloaded.prewarm();
    await new Promise((resolve) => setTimeout(resolve, 0));
    now += 1_000;
    reloaded.beginLogin();
    expect(
      JSON.parse(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent') ?? '{}'),
    ).toMatchObject({ startedAt: NOW + 4_000, flow: 'ordinary' });

    window.sessionStorage.setItem(
      'prompt-runner.analytics.signup-intent',
      JSON.stringify({
        generation: 'stale-no-context',
        startedAt: NOW,
        clientId: 'client-1',
        sessionId: 'session-1',
        flow: 'ordinary',
      }),
    );
    const unavailable = createSignupAttribution({
      analytics: {
        getClientId: vi.fn().mockResolvedValue(null),
        getSessionId: vi.fn().mockResolvedValue(null),
        signUp: vi.fn(),
      },
      now: () => now,
    });
    unavailable.beginLogin();
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBeNull();
  });

  it('does not emit sign_up when the authenticated account is not a new signup', async () => {
    const analytics = tag();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: false }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics,
      fetch: fetchImpl,
      now: () => NOW,
      apiBaseUrl: 'https://api.example.test',
    });
    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.beginLogin(true);

    await attribution.claim({ accessToken: 'existing-account' });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(analytics.signUp).not.toHaveBeenCalled();
  });

  it('discards stale, replaced, logged-out, replayed, and context-mismatched returns', async () => {
    const analytics = tag({ clientId: 'client-1', sessionId: 'session-1' });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    let now = NOW;
    const attribution = createSignupAttribution({
      analytics,
      fetch: fetchImpl,
      now: () => now,
      apiBaseUrl: 'https://api.example.test',
      maxAgeMs: 60_000,
    });

    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    now += 60_001;
    await attribution.claim({ accessToken: 'expired' });

    now = NOW;
    attribution.begin();
    attribution.discard();
    await attribution.claim({ accessToken: 'logged-out' });

    attribution.begin();
    (analytics.getSessionId as ReturnType<typeof vi.fn>).mockResolvedValue('session-2');
    await attribution.claim({ accessToken: 'replayed' });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(analytics.signUp).not.toHaveBeenCalled();
  });

  it('does not emit after a newer login generation supersedes an async claim', async () => {
    const analytics = tag();
    let resolveClaim!: (response: Response) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveClaim = resolve;
        }),
    );
    const attribution = createSignupAttribution({
      analytics,
      fetch: fetchImpl,
      now: () => NOW,
      apiBaseUrl: 'https://api.example.test',
    });
    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    const claim = attribution.claim({ accessToken: 'old-login' });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());

    attribution.begin();
    resolveClaim(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    await claim;

    expect(analytics.signUp).not.toHaveBeenCalled();
  });

  it('advances the operation generation during a deferred getter while preserving the intent', async () => {
    let resolveClient!: (value: string) => void;
    let resolveSession!: (value: string) => void;
    const analytics = tag();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ eligible: true }), { status: 200 }));
    const attribution = createSignupAttribution({
      analytics,
      fetch: fetchImpl,
      now: () => NOW,
      apiBaseUrl: 'https://api.example.test',
    });
    attribution.prewarm();
    await vi.waitFor(() => expect(analytics.getSessionId).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    attribution.begin();
    const before = window.sessionStorage.getItem('prompt-runner.analytics.signup-intent');

    (analytics.getClientId as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<string>((resolve) => (resolveClient = resolve)),
    );
    (analytics.getSessionId as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<string>((resolve) => (resolveSession = resolve)),
    );
    const claim = attribution.claim({ accessToken: 'deferred-token' });
    await vi.waitFor(() => expect(analytics.getClientId).toHaveBeenCalledTimes(2));

    attribution.beginLogin(true);
    expect(window.sessionStorage.getItem('prompt-runner.analytics.signup-intent')).toBe(before);
    resolveClient('client-1');
    resolveSession('session-1');
    await claim;

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(analytics.signUp).not.toHaveBeenCalled();

    (analytics.getClientId as ReturnType<typeof vi.fn>).mockResolvedValue('client-1');
    (analytics.getSessionId as ReturnType<typeof vi.fn>).mockResolvedValue('session-1');
    await attribution.claim({ accessToken: 'retry-token' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(analytics.signUp).toHaveBeenCalledOnce();
  });
});
