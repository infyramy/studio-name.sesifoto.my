import type { TranslationKey } from "@/locales/types";

export const HOLD_ERROR = {
  SLOT_NO_LONGER_AVAILABLE: "SLOT_NO_LONGER_AVAILABLE",
  SLOT_TIME_HAS_PASSED: "SLOT_TIME_HAS_PASSED",
  HOLD_VERIFICATION_FAILED: "HOLD_VERIFICATION_FAILED",
  HOLD_SERVICE_UNAVAILABLE: "HOLD_SERVICE_UNAVAILABLE",
} as const;

export type HoldErrorCode = (typeof HOLD_ERROR)[keyof typeof HOLD_ERROR];

function apiErrorParts(error: unknown): {
  status?: number;
  parts: string[];
} {
  const e = error as {
    status?: number;
    statusCode?: number;
    data?: { message?: string | string[] };
    response?: { status?: number; _data?: { message?: string | string[] } };
    message?: string;
  };
  const status =
    e?.status ?? e?.statusCode ?? e?.response?.status ?? undefined;
  const raw =
    e?.data?.message ?? e?.response?._data?.message ?? e?.message ?? "";
  const parts = Array.isArray(raw)
    ? raw.map((item) => String(item))
    : raw
      ? [String(raw)]
      : [];
  return { status, parts };
}

/** Map a failed hold API call to a stable client error code. */
export function parseHoldApiError(error: unknown): HoldErrorCode | null {
  const { status, parts } = apiErrorParts(error);
  const joined = parts.join(" ").toLowerCase();

  if (parts.includes(HOLD_ERROR.SLOT_NO_LONGER_AVAILABLE)) {
    return HOLD_ERROR.SLOT_NO_LONGER_AVAILABLE;
  }
  if (parts.includes(HOLD_ERROR.SLOT_TIME_HAS_PASSED)) {
    return HOLD_ERROR.SLOT_TIME_HAS_PASSED;
  }
  if (
    status === 403 ||
    joined.includes("verification required") ||
    joined.includes("verification failed")
  ) {
    return HOLD_ERROR.HOLD_VERIFICATION_FAILED;
  }
  if (
    status === 503 ||
    joined.includes("verification is unavailable") ||
    joined.includes("turnstiletoken should not exist")
  ) {
    return HOLD_ERROR.HOLD_SERVICE_UNAVAILABLE;
  }
  return null;
}

export function rethrowHoldApiError(error: unknown): never {
  const code = parseHoldApiError(error);
  if (code) {
    throw new Error(code);
  }
  throw error;
}

type ModalFn = (config: {
  title: string;
  message: string;
  type: "error" | "info" | "warning";
  confirmText: string;
}) => Promise<void>;

/** Client-facing hold failure dialog. Returns true when the error was recognized. */
export async function showHoldCreationError(
  error: unknown,
  options: {
    showModal: ModalFn;
    t: (key: TranslationKey) => string;
    onRefreshSlots?: () => Promise<void>;
  },
): Promise<boolean> {
  const code =
    parseHoldApiError(error) ||
    (error instanceof Error ? error.message : "");

  if (code === HOLD_ERROR.SLOT_NO_LONGER_AVAILABLE) {
    await options.showModal({
      title: options.t("slotNoLongerAvailable"),
      message: options.t("slotNoLongerAvailableMessage"),
      type: "error",
      confirmText: options.t("ok"),
    });
    await options.onRefreshSlots?.();
    return true;
  }

  if (code === HOLD_ERROR.SLOT_TIME_HAS_PASSED) {
    await options.showModal({
      title: options.t("slotTimeHasPassed"),
      message: options.t("slotTimeHasPassedMessage"),
      type: "error",
      confirmText: options.t("ok"),
    });
    await options.onRefreshSlots?.();
    return true;
  }

  if (code === HOLD_ERROR.HOLD_VERIFICATION_FAILED) {
    await options.showModal({
      title: options.t("holdVerificationFailedTitle"),
      message: options.t("holdVerificationFailedMessage"),
      type: "error",
      confirmText: options.t("ok"),
    });
    return true;
  }

  if (code === HOLD_ERROR.HOLD_SERVICE_UNAVAILABLE) {
    await options.showModal({
      title: options.t("holdServiceUnavailableTitle"),
      message: options.t("holdServiceUnavailableMessage"),
      type: "error",
      confirmText: options.t("ok"),
    });
    return true;
  }

  return false;
}