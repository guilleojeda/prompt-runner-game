import type { SignupAnalyticsTag } from './signup-attribution.js';

export const PUBLIC_MEASUREMENT_ID = 'G-M21388WDVP';

const PRODUCTION_ORIGIN = 'https://robotrunner.guilleojeda.com';
const PRODUCTION_HOST = 'robotrunner.guilleojeda.com';
const OUTBOUND_ORIGIN = 'https://guilleojeda.com';
const TAG_SCRIPT_ID = 'prompt-runner-google-tag';
const COOKIE_DOMAIN = PRODUCTION_HOST;
const COOKIE_PREFIX = 'rr';
const CALLBACK_KEYS = new Set([
  'code',
  'state',
  'error',
  'error_description',
  'error_uri',
  'session_state',
]);
const CAMPAIGN_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_id',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
  'utm_term',
  'utm_content',
] as const;
const SAFE_CAMPAIGN_VALUE = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,99}$/u;
const SAFE_HASHES: Readonly<Record<string, ReadonlySet<string>>> = {
  '/': new Set([
    '#contenido',
    '#hero-title',
    '#screens-title',
    '#como-se-juega',
    '#steps-title',
    '#el-desafio',
    '#challenge-title',
    '#beta-title',
    '#faq-title',
  ]),
  '/privacidad': new Set([
    '#contenido',
    '#informacion-title',
    '#uso-title',
    '#conservacion-title',
    '#medicion-title',
    '#compartir-title',
  ]),
  '/jugar': new Set([
    '#decision-detail',
    '#decision-detail-title',
    '#decision-inspector-title',
    '#attempt-history-title',
    '#robot-editor-title',
    '#course-preview-title',
    '#workspace-activity-lock',
    '#saved-robots-title',
    '#attempt-workspace-title',
    '#active-attempts-title',
    '#result-share-title',
    '#attempt-configuration-title',
  ]),
};
const PAGE_TITLES: Readonly<Record<string, string>> = {
  '/': 'Robot Runner: A puro prompt',
  '/jugar': 'Jugar | Robot Runner: A puro prompt',
  '/privacidad': 'Privacidad | Robot Runner: A puro prompt',
};

type GtagCall = IArguments;
type Gtag = (...args: unknown[]) => void;

export interface AnalyticsWindow {
  dataLayer?: GtagCall[];
  gtag?: Gtag;
  [key: `ga-disable-${string}`]: boolean | undefined;
}

interface CampaignFields {
  campaign_source?: string;
  campaign_medium?: string;
  campaign_name?: string;
  campaign_term?: string;
  campaign_content?: string;
}

interface PageMetadata extends CampaignFields {
  page_location: string;
  page_referrer: string;
  page_title: string;
  content_language: 'es' | 'en' | 'unknown';
}

const analyticsWindow = (): AnalyticsWindow => window as unknown as AnalyticsWindow;

const canonicalPath = (pathname: string): string | undefined => {
  if (pathname === '/' || pathname === '') return '/';
  if (pathname === '/jugar' || pathname === '/jugar/') return '/jugar';
  if (pathname === '/privacidad' || pathname === '/privacidad/') return '/privacidad';
  return undefined;
};

const isProductionPage = (url: URL): boolean =>
  url.origin === PRODUCTION_ORIGIN && canonicalPath(url.pathname) !== undefined;

const isCallbackUrl = (url: URL): boolean =>
  [...url.searchParams.keys()].some((key) => CALLBACK_KEYS.has(key));

const safeCampaignValue = (value: string): string | undefined => {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    !SAFE_CAMPAIGN_VALUE.test(trimmed) ||
    /^(?:https?|javascript|data):/iu.test(trimmed) ||
    /^\d{7,}$/u.test(trimmed) ||
    /^[\da-f]{32,64}$/iu.test(trimmed) ||
    /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(trimmed) ||
    /^\d{8,}-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(trimmed) ||
    /^[\da-z_-]+\.[\da-z_-]+\.[\da-z_-]+$/iu.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
};

const safeCampaignValues = (url: URL): Map<(typeof CAMPAIGN_KEYS)[number], string> => {
  const values = new Map<(typeof CAMPAIGN_KEYS)[number], string>();
  for (const key of CAMPAIGN_KEYS) {
    const entries = url.searchParams.getAll(key);
    if (entries.length !== 1) continue;
    const value = safeCampaignValue(entries[0]);
    if (value !== undefined) values.set(key, value);
  }
  return values;
};

const campaignFieldsFor = (url: URL): CampaignFields => {
  const values = safeCampaignValues(url);
  return {
    ...(values.has('utm_source') ? { campaign_source: values.get('utm_source') } : {}),
    ...(values.has('utm_medium') ? { campaign_medium: values.get('utm_medium') } : {}),
    ...(values.has('utm_campaign') ? { campaign_name: values.get('utm_campaign') } : {}),
    ...(values.has('utm_term') ? { campaign_term: values.get('utm_term') } : {}),
    ...(values.has('utm_content') ? { campaign_content: values.get('utm_content') } : {}),
  };
};

const sanitizedPageUrl = (url: URL): URL => {
  const sanitized = new URL(PRODUCTION_ORIGIN);
  sanitized.pathname = canonicalPath(url.pathname) ?? '/';
  sanitized.search = new URLSearchParams([...safeCampaignValues(url)]).toString();
  const allowedHashes = SAFE_HASHES[sanitized.pathname];
  if (allowedHashes?.has(url.hash)) sanitized.hash = url.hash;
  return sanitized;
};

const safeReferrer = (value: string): string => {
  if (!value) return '';
  let referrer: URL;
  try {
    referrer = new URL(value);
  } catch {
    return '';
  }
  if (
    !['http:', 'https:'].includes(referrer.protocol) ||
    referrer.username ||
    referrer.password ||
    referrer.hostname.endsWith('.amazoncognito.com')
  ) {
    return '';
  }
  if (referrer.origin === PRODUCTION_ORIGIN) {
    const path = canonicalPath(referrer.pathname);
    return path === undefined ? '' : `${PRODUCTION_ORIGIN}${path}`;
  }
  return `${referrer.origin}/`;
};

const contentLanguage = (): 'es' | 'en' | 'unknown' => {
  const language = document.documentElement.lang.trim().toLowerCase();
  if (language === 'es' || language.startsWith('es-')) return 'es';
  if (language === 'en' || language.startsWith('en-')) return 'en';
  return 'unknown';
};

const analyticsDisabled = (win: AnalyticsWindow): boolean =>
  win[`ga-disable-${PUBLIC_MEASUREMENT_ID}`] === true || navigator.doNotTrack === '1';

const TAG_GET_TIMEOUT_MS = 500;

export function publicAnalyticsReady(): boolean {
  try {
    const current = new URL(window.location.href);
    return (
      isProductionPage(current) &&
      !isCallbackUrl(current) &&
      document.getElementById(TAG_SCRIPT_ID) !== null &&
      !analyticsDisabled(analyticsWindow())
    );
  } catch {
    return false;
  }
}

const normalizedTagValue = (field: 'client_id' | 'session_id', value: unknown): string | null => {
  if (field === 'session_id') {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      return String(value);
    }
    if (
      typeof value === 'string' &&
      value.trim().length <= 256 &&
      /^[1-9]\d*$/u.test(value.trim())
    ) {
      return value.trim();
    }
    return null;
  }
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
};

const publicTagGetter = (field: 'client_id' | 'session_id'): Promise<string | null> => {
  const win = analyticsWindow();
  if (!publicAnalyticsReady() || !win.gtag) return Promise.resolve(null);
  const gtag = win.gtag;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown): void => {
      if (settled) return;
      settled = true;
      resolve(normalizedTagValue(field, value));
    };
    const timeout = globalThis.setTimeout(() => finish(null), TAG_GET_TIMEOUT_MS);
    try {
      gtag('get', PUBLIC_MEASUREMENT_ID, field, (value: unknown) => {
        globalThis.clearTimeout(timeout);
        finish(value);
      });
    } catch {
      globalThis.clearTimeout(timeout);
      finish(null);
    }
  });
};

/** Adapter used by verified signup attribution; keeps one public tag gate and language policy. */
export function createPublicSignupAnalyticsTag(): SignupAnalyticsTag {
  return {
    getClientId: () => publicTagGetter('client_id'),
    getSessionId: () => publicTagGetter('session_id'),
    signUp: () => {
      const win = analyticsWindow();
      if (!publicAnalyticsReady() || !win.gtag) return;
      const gtag = win.gtag;
      try {
        gtag('event', 'sign_up', { content_language: contentLanguage() });
      } catch {
        // Analytics must never affect authentication.
      }
    },
  };
}

const installTag = (win: AnalyticsWindow, page: PageMetadata): Gtag => {
  const dataLayer = (win.dataLayer ??= []);
  const gtag =
    win.gtag ??
    function queuedGtag(): void {
      // eslint-disable-next-line prefer-rest-params -- Google's tag queue expects native arguments.
      dataLayer.push(arguments);
    };
  win.gtag = gtag;

  gtag('js', new Date());
  gtag('set', {
    page_location: page.page_location,
    page_referrer: page.page_referrer,
    page_title: page.page_title,
    content_language: page.content_language,
  });
  gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: 'granted',
  });
  gtag('set', 'ads_data_redaction', true);
  gtag('set', 'allow_google_signals', false);
  gtag('set', 'allow_ad_personalization_signals', false);
  gtag('config', PUBLIC_MEASUREMENT_ID, {
    send_page_view: false,
    cookie_domain: COOKIE_DOMAIN,
    cookie_prefix: COOKIE_PREFIX,
    cookie_flags: 'SameSite=Lax;Secure',
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    ads_data_redaction: true,
    page_location: page.page_location,
    page_referrer: page.page_referrer,
    page_title: page.page_title,
    content_language: page.content_language,
  });
  return gtag;
};

const appendTagScript = (): void => {
  if (document.getElementById(TAG_SCRIPT_ID)) return;
  const script = document.createElement('script');
  script.id = TAG_SCRIPT_ID;
  script.async = true;
  script.referrerPolicy = 'no-referrer';
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(PUBLIC_MEASUREMENT_ID)}`;
  script.addEventListener('error', () => {
    script.dataset.loadError = 'true';
  });
  document.head.appendChild(script);
};

const installOutboundMeasurement = (gtag: Gtag, pageUrl: URL): void => {
  if (document.documentElement.dataset.publicAnalyticsOutbound === 'true') return;
  document.documentElement.dataset.publicAnalyticsOutbound = 'true';
  const measureOutbound = (event: Event): void => {
    if (event instanceof MouseEvent) {
      if (event.type === 'click' && event.button !== 0) return;
      if (event.type === 'auxclick' && event.button !== 1) return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    let destination: URL;
    try {
      destination = new URL(link.href);
    } catch {
      return;
    }
    if (
      destination.origin !== OUTBOUND_ORIGIN ||
      destination.pathname !== '/' ||
      destination.username ||
      destination.password ||
      isCallbackUrl(destination)
    ) {
      return;
    }
    const safeDestination = new URL('/', OUTBOUND_ORIGIN);
    safeDestination.search = new URLSearchParams([...safeCampaignValues(destination)]).toString();
    try {
      gtag('event', 'click', {
        outbound: true,
        link_url: safeDestination.href,
        link_domain: destination.hostname,
        content_language: contentLanguage(),
        ...campaignFieldsFor(pageUrl),
      });
    } catch {
      // Analytics must never affect the public navigation.
    }
  };
  document.addEventListener('click', measureOutbound, true);
  document.addEventListener('auxclick', measureOutbound, true);
};

export function startPublicAnalytics(): boolean {
  try {
    const current = new URL(window.location.href);
    if (!isProductionPage(current)) return false;
    if (isCallbackUrl(current)) return false;

    const sanitized = sanitizedPageUrl(current);
    const sanitizedHref = sanitized.href;
    if (sanitizedHref !== current.href) {
      try {
        window.history.replaceState(
          window.history.state,
          PAGE_TITLES[sanitized.pathname],
          sanitizedHref,
        );
      } catch {
        // A blocked history API must not load the tag with an unsafe referrer URL.
        return false;
      }
    }

    const win = analyticsWindow();
    if (analyticsDisabled(win) || document.getElementById(TAG_SCRIPT_ID)) return false;

    const pageReferrer = safeReferrer(document.referrer);
    const pageLocation = new URL(sanitizedHref);
    pageLocation.hash = '';
    const language = contentLanguage();
    const page: PageMetadata = {
      page_location: pageLocation.href,
      page_referrer: pageReferrer,
      page_title: PAGE_TITLES[sanitized.pathname],
      content_language: language,
      ...campaignFieldsFor(sanitized),
    };
    const gtag = installTag(win, page);
    gtag('event', 'page_view', {
      ...page,
    });
    installOutboundMeasurement(gtag, sanitized);
    appendTagScript();
    return true;
  } catch {
    // Analytics is strictly best-effort and must not affect auth or gameplay.
    return false;
  }
}
