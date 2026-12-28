const MAX_EXTERNAL_URL_LENGTH = 2048;

/**
 * Validate and normalize an external HTTP/HTTPS URL before rendering in href/window.open.
 * Rejects empty values, unsafe schemes (javascript:, data:, vbscript:, ftp:, file:),
 * ASCII control characters, embedded credentials, and hostless strings.
 */
export function sanitizeExternalHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH) {
    return null;
  }

  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (!host) {
      return null;
    }

    const isLocalHost = host === "localhost" || host === "127.0.0.1";
    if (!isLocalHost && !host.includes(".")) {
      return null;
    }

    return parsed.toString();
  } catch {
    return null;
  }
}
