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

/**
 * Get a fresh single-use Turnstile token for one protected request.
 */
export async function getTurnstileToken(): Promise<string | undefined> {
  if (!platformSiteKey) {
    return undefined;
  }
  if (pending) {
    return pending;
  }

  const turnstile = await loadTurnstile();

  pending = new Promise<string>((resolve, reject) => {
    pendingResolve = resolve;
    pendingReject = reject;
  });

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
  } else {
    turnstile.reset(widgetId);
  }

  turnstile.execute(widgetId);
  return pending;
}
