/**
 * Per-studio Meta Pixel. Loads only after the visitor accepts tracking.
 * Purchase event ids must match the API (sorted booking ids).
 */

const CONSENT_KEY = "sesifoto_meta_consent";
const SCRIPT_ID = "sesifoto-meta-pixel";

type Fbq = ((...args: unknown[]) => void) & {
  callMethod?: (...args: unknown[]) => void;
  queue: unknown[][];
  loaded: boolean;
  version: string;
  push: (...args: unknown[]) => void;
};

declare global {
  interface Window {
    fbq?: Fbq;
    _fbq?: Fbq;
  }
}

let activePixelId: string | null = null;

export function metaPurchaseEventId(bookingIds: string[]): string {
  return `purchase_${[...bookingIds].filter(Boolean).sort().join(",")}`;
}

export function getMetaConsent(): "granted" | "denied" | null {
  try {
    const value = localStorage.getItem(CONSENT_KEY);
    if (value === "granted" || value === "denied") return value;
  } catch {
    // Private mode can block storage.
  }
  return null;
}

export function setMetaConsent(value: "granted" | "denied"): void {
  try {
    localStorage.setItem(CONSENT_KEY, value);
  } catch {
    // Ignore storage failures. Tracking stays off.
  }
}

function loadPixel(pixelId: string): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (activePixelId === pixelId && window.fbq) return;

  if (!window.fbq) {
    const fbq = function (...args: unknown[]) {
      if (fbq.callMethod) {
        fbq.callMethod(...args);
      } else {
        fbq.queue.push(args);
      }
    } as Fbq;
    fbq.queue = [];
    fbq.loaded = true;
    fbq.version = "2.0";
    fbq.push = fbq;
    window.fbq = fbq;
    window._fbq = fbq;

    const script = document.createElement("script");
    script.id = SCRIPT_ID;
    script.async = true;
    script.src = "https://connect.facebook.net/en_US/fbevents.js";
    document.head.appendChild(script);
  }

  window.fbq("init", pixelId);
  activePixelId = pixelId;
}

export function enableMetaPixel(pixelId: string | null | undefined): void {
  if (!pixelId || getMetaConsent() !== "granted") return;
  loadPixel(pixelId);
}

export function trackMeta(
  event: string,
  params?: Record<string, unknown>,
  eventId?: string,
): void {
  if (!activePixelId || !window.fbq || getMetaConsent() !== "granted") return;
  if (eventId) {
    window.fbq("track", event, params ?? {}, { eventID: eventId });
    return;
  }
  window.fbq("track", event, params ?? {});
}
