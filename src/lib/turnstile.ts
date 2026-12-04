/**
 * Invisible Cloudflare Turnstile helper for public booking actions.
 * Site key comes from GET /public/booking-protection (superadmin config).
 */

const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let platformSiteKey: string | undefined;

export function setTurnstileSiteKey(siteKey: string | null | undefined): void {
  platformSiteKey = siteKey?.trim() || undefined;
}

interface TurnstileRenderOptions {
  sitekey: string;
  execution: "execute";
  appearance: "interaction-only";
  callback: (token: string) => void;
  "error-callback": () => void;
  "timeout-callback": () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  execute: (widgetId: string) => void;
  reset: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<TurnstileApi> | null = null;
let widgetId: string | null = null;
let pending: Promise<string> | null = null;
/** In-flight token while the hold confirmation modal is open. */
let prefetchPromise: Promise<string | undefined> | null = null;
let pendingResolve: ((token: string) => void) | null = null;
let pendingReject: ((error: Error) => void) | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (!scriptPromise) {
    scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TURNSTILE_SCRIPT_URL;
      script.async = true;
      script.onload = () => {
        if (window.turnstile) {
          resolve(window.turnstile);
        } else {
          scriptPromise = null;
          reject(new Error("Turnstile failed to initialise"));
        }
      };
      script.onerror = () => {
        scriptPromise = null;
        reject(new Error("Turnstile failed to load"));
      };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

function settle(token?: string, error?: Error) {
  if (token) {
    pendingResolve?.(token);
  } else {
    pendingReject?.(error ?? new Error("Turnstile verification failed"));
  }
  pending = null;
  pendingResolve = null;
  pendingReject = null;
}

async function ensureTurnstileWidget(): Promise<TurnstileApi | null> {
  if (!platformSiteKey) {
    return null;
  }
  const turnstile = await loadTurnstile();
  if (widgetId === null) {
    const container = document.createElement("div");
    container.style.display = "none";
    document.body.appendChild(container);

    widgetId = turnstile.render(container, {
      sitekey: platformSiteKey,
      execution: "execute",
      appearance: "interaction-only",
      callback: (token) => settle(token),
      "error-callback": () => settle(undefined, new Error("Turnstile error")),
      "timeout-callback": () =>
        settle(undefined, new Error("Turnstile timed out")),
    });
  }
  return turnstile;
}

/** Load Cloudflare script and render widget before the customer confirms a hold. */
export function preloadTurnstile(): void {
  if (!platformSiteKey) {
    return;
  }
  void ensureTurnstileWidget().catch(() => {
    // Hold flow will try again when reserving a slot.
  });
}

const CLIENT_TURNSTILE_TIMEOUT_MS = 20_000;

async function acquireTurnstileToken(): Promise<string | undefined> {
  if (!platformSiteKey) {
    return undefined;
  }
  if (pending) {
    return pending;
  }

  const turnstile = await ensureTurnstileWidget();
  if (!turnstile || widgetId === null) {
    return undefined;
  }

  pending = new Promise<string>((resolve, reject) => {
    pendingResolve = resolve;
    pendingReject = reject;
  });

  turnstile.reset(widgetId);
  turnstile.execute(widgetId);

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error("Turnstile timed out")),
      CLIENT_TURNSTILE_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([pending, timeout]);
  } catch {
    settle(undefined, new Error("Turnstile timed out"));
    return undefined;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/** Start Turnstile while the hold confirmation modal is open. */
export function prefetchTurnstileToken(): void {
  if (!platformSiteKey || prefetchPromise || pending) {
    return;
  }
  prefetchPromise = acquireTurnstileToken().finally(() => {
    prefetchPromise = null;
  });
}

export function discardCachedTurnstileToken(): void {
  prefetchPromise = null;
}

/** Use a prefetched token when possible, otherwise request one now. */
export async function getTurnstileTokenForHold(): Promise<string | undefined> {
  if (prefetchPromise) {
    return prefetchPromise;
  }
  return acquireTurnstileToken();
}

/** @deprecated Use getTurnstileTokenForHold at hold time. */
export async function getTurnstileToken(): Promise<string | undefined> {
  return acquireTurnstileToken();
}
