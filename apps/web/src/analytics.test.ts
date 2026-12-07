// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPublicAnalytics, type AnalyticsWindow } from './analytics.js';

const productionOrigin = 'https://robotrunner.guilleojeda.com';
const measurementId = 'G-M21388WDVP';

let testLocation: { href: string };
let testHistory: Pick<History, 'replaceState' | 'state'>;

function analyticsWindow(): AnalyticsWindow {
  return window as unknown as AnalyticsWindow;
}

function dataLayer(): IArguments[] {
  return analyticsWindow().dataLayer ?? [];
}

function callsNamed(name: string): IArguments[] {
  return dataLayer().filter((entry) => entry[0] === name);
}

function setUrl(url: string): void {
  testLocation.href = url;
}

function start(): boolean {
  return startPublicAnalytics();
}

describe('public production analytics', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-public-analytics-outbound');
    Object.defineProperty(document, 'referrer', { configurable: true, value: '' });
    document.title = 'Robot Runner';
    document.documentElement.lang = 'es-AR';
    testLocation = { href: `${productionOrigin}/` };
    testHistory = {
      state: null,
      replaceState: vi.fn((_state, _title, url) => {
        testLocation.href = String(url);
      }),
    };
    const browserWindow = window;
    vi.stubGlobal(
      'window',
      new Proxy(browserWindow, {
        get(target, property, receiver) {
          if (property === 'location') return testLocation;
          if (property === 'history') return testHistory;
          return Reflect.get(target, property, receiver);
        },
      }),
    );
    vi.stubGlobal('navigator', { language: 'en-US' });
  });

  afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-public-analytics-outbound');
    delete analyticsWindow().dataLayer;
    delete analyticsWindow().gtag;
    vi.unstubAllGlobals();
  });

  it('does not load on localhost, previews, monitoring, or unexpected production paths', () => {
    for (const url of [
      'http://localhost:5173/',
      'https://preview.example.com/',
      'https://monitor.robotrunner.guilleojeda.com/',
      `${productionOrigin}/unexpected`,
    ]) {
      setUrl(url);
      start();
    }

    expect(document.querySelector('script[src*="googletagmanager"]')).toBeNull();
    expect(analyticsWindow().dataLayer).toBeUndefined();
  });

  it('configures the normal tag with explicit page views and private host-scoped settings', () => {
    start();
    start();

    const script = document.querySelector('script[src*="googletagmanager"]') as HTMLScriptElement;
    expect(script).toBeTruthy();
    expect(script.src).toContain(`id=${measurementId}`);
    expect(script.async).toBe(true);
    expect(script.referrerPolicy).toBe('no-referrer');
    expect(callsNamed('js')).toHaveLength(1);
    expect(callsNamed('config')).toHaveLength(1);
    expect(callsNamed('event').filter((entry) => entry[1] === 'page_view')).toHaveLength(1);

    const config = callsNamed('config')[0];
    expect(config[1]).toBe(measurementId);
    expect(config[2]).toMatchObject({
      send_page_view: false,
      cookie_domain: 'robotrunner.guilleojeda.com',
      cookie_prefix: 'rr',
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      ads_data_redaction: true,
    });
    expect(JSON.stringify(dataLayer())).not.toContain('user_id');
    expect(JSON.stringify(dataLayer())).not.toContain('email');
    expect(callsNamed('set').filter((entry) => typeof entry[1] === 'object')).toHaveLength(1);
    const metadataSetIndex = dataLayer().findIndex(
      (entry) => entry[0] === 'set' && typeof entry[1] === 'object',
    );
    const configIndex = dataLayer().findIndex((entry) => entry[0] === 'config');
    expect(metadataSetIndex).toBeGreaterThanOrEqual(0);
    expect(metadataSetIndex).toBeLessThan(configIndex);
  });

  it('sanitizes acquisition and referrer data before loading the tag', () => {
    setUrl(
      `${productionOrigin}/jugar?utm_source=audience_dashboard_test&utm_medium=referral&utm_campaign=ga4_setup&utm_content=alice%40example.com`,
    );
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: 'https://evil.example/path?email=alice%40example.com#secret',
    });

    start();

    expect(testLocation.href).toBe(
      `${productionOrigin}/jugar?utm_source=audience_dashboard_test&utm_medium=referral&utm_campaign=ga4_setup`,
    );
    expect(JSON.stringify(dataLayer())).toContain('audience_dashboard_test');
    expect(JSON.stringify(dataLayer())).not.toContain('alice@example.com');
    expect(JSON.stringify(dataLayer())).not.toContain('code');
    expect(JSON.stringify(dataLayer())).not.toContain('nonce');
    expect(JSON.stringify(dataLayer())).not.toContain('email');

    const pageView = callsNamed('event').find((entry) => entry[1] === 'page_view');
    expect(pageView?.[2]).toMatchObject({
      page_referrer: 'https://evil.example/',
      content_language: 'es',
    });
  });

  it('defers callback cleanup until auth has consumed the callback and preserves session storage', () => {
    setUrl(`${productionOrigin}/jugar?code=secret&state=nonce&utm_source=campaign`);
    window.sessionStorage.setItem('oidc.test', 'keep');

    start();

    expect(document.querySelector('script[src*="googletagmanager"]')).toBeNull();
    expect(testLocation.href).toContain('code=secret');
    expect(window.sessionStorage.getItem('oidc.test')).toBe('keep');

    setUrl(`${productionOrigin}/jugar?utm_source=campaign`);
    start();

    expect(testLocation.href).toBe(`${productionOrigin}/jugar?utm_source=campaign`);
    expect(window.sessionStorage.getItem('oidc.test')).toBe('keep');
    expect(callsNamed('event').filter((entry) => entry[1] === 'page_view')).toHaveLength(1);
  });

  it('keeps safe public hash navigation while excluding fragments from the page identity', () => {
    setUrl(`${productionOrigin}/#como-se-juega`);

    start();

    expect(testLocation.href).toBe(`${productionOrigin}/#como-se-juega`);
    const pageView = callsNamed('event').find((entry) => entry[1] === 'page_view');
    expect(pageView?.[2]).toMatchObject({ page_location: `${productionOrigin}/` });
  });

  it('keeps known game anchors while excluding opaque identifiers from campaigns', () => {
    setUrl(`${productionOrigin}/jugar#decision-detail`);

    start();

    expect(testLocation.href).toBe(`${productionOrigin}/jugar#decision-detail`);

    const opaqueValues = [
      '550e8400-e29b-41d4-a716-446655440000',
      '20261207140908-550e8400-e29b-41d4-a716-446655440000',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature',
      '0123456789abcdef0123456789abcdef',
    ];
    for (const value of opaqueValues) {
      document.head.innerHTML = '';
      delete analyticsWindow().dataLayer;
      delete analyticsWindow().gtag;
      document.documentElement.removeAttribute('data-public-analytics-outbound');
      testLocation.href = `${productionOrigin}/jugar?utm_source=${encodeURIComponent(value)}`;

      start();

      expect(testLocation.href).toBe(`${productionOrigin}/jugar`);
      const pageView = callsNamed('event').find((entry) => entry[1] === 'page_view');
      expect(pageView?.[2]).not.toHaveProperty('campaign_source');
    }
  });

  it('keeps a safe first-party route as the previous-page referrer', () => {
    setUrl(`${productionOrigin}/privacidad`);
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: `${productionOrigin}/jugar?code=secret#private`,
    });

    start();

    const pageView = callsNamed('event').find((entry) => entry[1] === 'page_view');
    expect(pageView?.[2]).toMatchObject({ page_referrer: `${productionOrigin}/jugar` });
  });

  it('measures only the approved public footer destination', () => {
    document.body.innerHTML = `
      <footer>
        <a id="approved" href="https://guilleojeda.com/?utm_campaign=public_sidebar&amp;private=discard">Guille Ojeda</a>
        <a id="auth" href="https://prompt-runner-game.auth.us-east-1.amazoncognito.com/logout">Salir</a>
      </footer>
    `;
    start();

    for (const link of document.querySelectorAll<HTMLAnchorElement>('a')) {
      link.addEventListener('click', (event) => event.preventDefault());
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    document
      .querySelector<HTMLAnchorElement>('#approved')!
      .dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));

    const outbound = callsNamed('event').filter(
      (entry) => entry[1] === 'click' && (entry[2] as { outbound?: unknown }).outbound === true,
    );
    expect(outbound).toHaveLength(2);
    expect(outbound[0][2]).toMatchObject({
      link_url: 'https://guilleojeda.com/?utm_campaign=public_sidebar',
      link_domain: 'guilleojeda.com',
      content_language: 'es',
    });
  });

  it('does not break when the tag script fails to load', () => {
    expect(() => start()).not.toThrow();
    const script = document.querySelector('script[src*="googletagmanager"]') as HTMLScriptElement;
    expect(() => script.onerror?.(new Event('error'))).not.toThrow();
    expect(callsNamed('event').filter((entry) => entry[1] === 'page_view')).toHaveLength(1);
  });

  it('does not break when history or gtag is unavailable', () => {
    testLocation.href = `${productionOrigin}/?unsafe=1`;
    testHistory.replaceState = vi.fn(() => {
      throw new Error('history blocked');
    });
    expect(() => start()).not.toThrow();
    expect(analyticsWindow().dataLayer).toBeUndefined();

    document.head.innerHTML = '';
    delete analyticsWindow().dataLayer;
    delete analyticsWindow().gtag;
    document.documentElement.removeAttribute('data-public-analytics-outbound');
    testLocation.href = `${productionOrigin}/jugar`;
    analyticsWindow().gtag = () => {
      throw new Error('gtag blocked');
    };
    expect(() => start()).not.toThrow();
  });
});
