<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from "vue";
import { useRouter, useRoute } from "vue-router";
import { useStudioStore } from "@/stores/studio";
import { useTranslation } from "@/composables/useTranslation";
import PoweredBySesifoto from "@/components/PoweredBySesifoto.vue";
import { api } from "@/services/api";
import { format } from "date-fns";
import QRCode from "qrcode";
import type { Booking } from "@/types";
import confetti from "canvas-confetti";
import { metaPurchaseEventId, trackMeta } from "@/lib/meta-pixel";
import {
  CheckCircle2,
  Loader2,
  Clock,
  Home,
  MessageCircle,
  CreditCard,
  Receipt,
  ChevronDown,
  Copy,
  Check,
  Camera,
  QrCode,
  CalendarPlus,
  ArrowUpRight,
} from "lucide-vue-next";

const router = useRouter();
const route = useRoute();
const studioStore = useStudioStore();
const { t } = useTranslation();

const bookingIdParam = route.params.bookingId as string;
const bookingIds = bookingIdParam.split(",").filter((id) => id.trim());
const bookings = ref<Booking[]>([]);
const isLoading = ref(true);
const error = ref<string | null>(null);
const expandedIndex = ref<number | null>(0);
const copiedBookingNumber = ref<string | null>(null);
const copiedAllIds = ref(false);
const confettiFired = ref(false);
const paymentPollTimedOut = ref(false);
const isVerifyingPayment = ref(false);
const PAYMENT_POLL_INTERVAL_MS = 1500;
const PAYMENT_POLL_TIMEOUT_MS = 30000;
let paymentPollTimer: number | undefined;
let paymentPollDeadline = 0;

const toggleAccordion = (index: number) => {
  expandedIndex.value = expandedIndex.value === index ? null : index;
};

const booking = computed(() => bookings.value[0] || null);
const isMultipleBookings = computed(() => bookings.value.length > 1);
const packageBooking = computed(() => {
  const firstId = bookings.value[0]?.package_id;
  if (!firstId) return null;
  if (!bookings.value.every((b) => b.package_id === firstId)) return null;
  const ordered = [...bookings.value].sort(
    (a, b) => (a.package_sequence || 0) - (b.package_sequence || 0),
  );
  return {
    id: firstId,
    name: ordered[0]?.package_name || t("packages"),
    timingMode: ordered[0]?.package_timing_mode || null,
    sessions: ordered,
  };
});
const displayBookings = computed(
  () => packageBooking.value?.sessions || bookings.value,
);
const standaloneBookings = computed(() =>
  packageBooking.value ? [] : displayBookings.value,
);
const packagePillParts = computed(() => {
  if (!packageBooking.value) return null;
  const mode =
    packageBooking.value.name ||
    (packageBooking.value.timingMode === "continuous"
      ? t("packageContinuous")
      : packageBooking.value.timingMode === "separated"
        ? t("packageSeparated")
        : t("packages"));
  return {
    mode,
    sessions: `${displayBookings.value.length} ${t("sessionsBooked")}`,
  };
});

const packagePayment = computed(() => {
  const sessions = packageBooking.value?.sessions;
  if (!sessions?.length) return null;

  const baseSession =
    sessions.find((s) => (s.base_price || 0) > 0) || sessions[0]!;
  const themeNames = sessions
    .map((s) => s.theme?.name)
    .filter(Boolean)
    .join(" + ");
  const pax = baseSession.pax_count || 0;

  const lineItems: Array<{ label: string; amount: number }> = [];
  if ((baseSession.base_price || 0) > 0) {
    lineItems.push({
      label: `${packageBooking.value!.name} (${themeNames} · ${pax} ${t("pax")})`,
      amount: baseSession.base_price || 0,
    });
  }

  // Package extras bind once (usually on the primary / base-price session)
  if (baseSession.extra_pax_fee && baseSession.extra_pax_fee > 0) {
    const extra = Math.max(
      0,
      (baseSession.pax_count || 0) - (baseSession.theme?.base_pax || 1),
    );
    lineItems.push({
      label: t("extraPaxCount").replace("{n}", String(extra)),
      amount: baseSession.extra_pax_fee,
    });
  }
  for (const addon of baseSession.addons || []) {
    lineItems.push({
      label: `${addon.addon.name} × ${addon.quantity}`,
      amount: addon.price_at_booking,
    });
  }
  for (const session of sessions) {
    if (session === baseSession) continue;
    if (
      session.special_pricing_applied &&
      session.special_pricing_applied !== 0
    ) {
      lineItems.push({
        label: `${session.theme?.name || t("booking")}: ${session.special_pricing_label || t("specialPrice")}`,
        amount: session.special_pricing_applied,
      });
    }
    // Legacy groups may still have per-set extras; surface them if present
    if (session.extra_pax_fee && session.extra_pax_fee > 0) {
      const extra = Math.max(
        0,
        session.pax_count - (session.theme?.base_pax || 1),
      );
      lineItems.push({
        label: `${session.theme?.name || t("booking")}: ${t("extraPaxCount").replace("{n}", String(extra))}`,
        amount: session.extra_pax_fee,
      });
    }
    for (const addon of session.addons || []) {
      lineItems.push({
        label: `${session.theme?.name || t("booking")}: ${addon.addon.name} × ${addon.quantity}`,
        amount: addon.price_at_booking,
      });
    }
  }

  const discountAmount = sessions.reduce(
    (sum, s) => sum + (s.discount_amount || 0),
    0,
  );
  const couponCode = sessions.find((s) => s.coupon_code)?.coupon_code;
  const totalAmount = sessions.reduce(
    (sum, s) => sum + (s.total_amount || 0),
    0,
  );
  const depositAmount = sessions.reduce(
    (sum, s) => sum + (s.deposit_amount || 0),
    0,
  );
  const balanceAmount = sessions.reduce(
    (sum, s) => sum + (s.balance_amount || 0),
    0,
  );
  const chipFeePaid = sessions.reduce(
    (sum, s) => sum + (s.chip_fee_paid || 0),
    0,
  );

  return {
    customer: sessions[0]!,
    statusSource: sessions[0]!,
    lineItems,
    discountAmount,
    couponCode,
    totalAmount,
    depositAmount,
    balanceAmount,
    chipFeePaid,
  };
});

const bookingQrUrl = ref("");

watch(
  () => bookings.value.map((item) => item.check_in_token || "").join(","),
  async (checkInTokens) => {
    const token = checkInTokens.split(",")[0];
    if (!token || typeof window === "undefined") {
      bookingQrUrl.value = "";
      return;
    }
    const bookingUrl = new URL(
      `https://office.sesifoto.my/studio/bookings/check-in?token=${encodeURIComponent(token)}`,
    ).toString();
    bookingQrUrl.value = await QRCode.toDataURL(bookingUrl, {
      margin: 1,
      width: 220,
    });
  },
);

const hasAnyPendingPayment = (bookingList: Booking[]) => {
  return bookingList.some((b) => b.payment_status === "pending");
};

const isCelebratoryPayment = (b: Booking | null) => {
  if (!b) return false;
  return b.payment_status === "paid" || b.payment_status === "partially_paid";
};

const hasConfirmedPayment = (b: Booking | null) => isCelebratoryPayment(b);

const fetchBookings = async () => {
  const lookupIds =
    bookings.value.length > 0 ? bookings.value.map((b) => b.id) : bookingIds;
  const latestBookings = await api.getBookingsBatch(lookupIds);
  if (latestBookings.length > 0) {
    bookings.value = latestBookings;
  }
  return latestBookings;
};

const verifyAndRefreshBookings = async () => {
  const targetId = bookings.value[0]?.id || bookingIds[0];
  if (!targetId) return bookings.value;
  try {
    isVerifyingPayment.value = true;
    await api.verifyBookingPayment(targetId);
  } catch {
    // Fallback to regular poll on transient verify error
  } finally {
    isVerifyingPayment.value = false;
  }
  return fetchBookings();
};

const isFailedOrCancelled = (b: Booking | null) => {
  if (!b) return false;
  return b.payment_status === "failed" || b.booking_status === "cancelled";
};

const stopPaymentPolling = () => {
  if (paymentPollTimer !== undefined) {
    window.clearInterval(paymentPollTimer);
    paymentPollTimer = undefined;
  }
};

const startPaymentPolling = () => {
  stopPaymentPolling();
  paymentPollTimedOut.value = false;
  let tick = 0;
  paymentPollDeadline = Date.now() + PAYMENT_POLL_TIMEOUT_MS;
  paymentPollTimer = window.setInterval(async () => {
    if (Date.now() >= paymentPollDeadline) {
      stopPaymentPolling();
      paymentPollTimedOut.value = true;
      return;
    }

    try {
      tick++;
      const latestBookings =
        tick % 2 === 1
          ? await verifyAndRefreshBookings()
          : await fetchBookings();
      if (!hasAnyPendingPayment(latestBookings)) {
        stopPaymentPolling();
      }
    } catch {
      // Keep last successful data and retry on next interval.
    }
  }, PAYMENT_POLL_INTERVAL_MS);
};

onMounted(async () => {
  try {
    const initialBookings = await fetchBookings();
    if (initialBookings.length === 0) {
      error.value = t("bookingNotFound");
    } else if (hasAnyPendingPayment(initialBookings)) {
      const checkedBookings = await verifyAndRefreshBookings();
      if (hasAnyPendingPayment(checkedBookings)) {
        startPaymentPolling();
      }
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : t("bookingNotFound");
  } finally {
    isLoading.value = false;
  }
});

onUnmounted(stopPaymentPolling);

function fireConfetti() {
  if (confettiFired.value) return;
  if (typeof window === "undefined") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  confettiFired.value = true;
  const colors = ["#000000", "#3a3a3c", "#34c759", "#f2f2f7", "#ffffff"];

  confetti({
    particleCount: 80,
    spread: 65,
    startVelocity: 34,
    origin: { x: 0.5, y: 0.12 },
    colors,
    disableForReducedMotion: true,
  });

  window.setTimeout(() => {
    confetti({
      particleCount: 36,
      angle: 60,
      spread: 50,
      origin: { x: 0, y: 0.7 },
      colors,
      disableForReducedMotion: true,
    });
    confetti({
      particleCount: 36,
      angle: 120,
      spread: 50,
      origin: { x: 1, y: 0.7 },
      colors,
      disableForReducedMotion: true,
    });
  }, 200);
}

watch(
  () => [isLoading.value, booking.value?.payment_status] as const,
  async ([loading, status]) => {
    if (loading || !status) return;
    if (!isCelebratoryPayment(booking.value)) return;
    await nextTick();
    fireConfetti();
    const eventId = metaPurchaseEventId(bookingIds);
    const seenKey = `meta_purchase_${eventId}`;
    try {
      if (sessionStorage.getItem(seenKey)) return;
      sessionStorage.setItem(seenKey, "1");
    } catch {
      // Still send once for this page load if storage is blocked.
    }
    const valueSen = bookings.value.reduce((sum, item) => {
      const base =
        item.payment_status === "partially_paid"
          ? item.deposit_amount
          : item.total_amount;
      return sum + (base || 0) + (item.chip_fee_paid || 0);
    }, 0);
    trackMeta(
      "Purchase",
      { currency: "MYR", value: valueSen / 100 },
      eventId,
    );
  },
);

const formatAmount = (amountInSen: number | undefined): string => {
  if (!amountInSen) return "RM 0.00";
  return `RM ${(amountInSen / 100).toFixed(2)}`;
};

const getFormattedDate = (b: Booking) => {
  const dateStr = b.booking_date;
  if (!dateStr) return "";
  try {
    const clean = dateStr.slice(0, 10);
    return format(new Date(`${clean}T00:00:00`), "d MMM yyyy");
  } catch {
    return dateStr;
  }
};

const getFormattedTime = (b: Booking) => {
  const formatTime = (time: string | undefined) => {
    if (!time) return "";
    const [hours, minutes] = time.split(":");
    const h = parseInt(hours || "0");
    const ampm = h >= 12 ? "PM" : "AM";
    const hour12 = h % 12 || 12;
    return `${hour12}:${minutes || "00"} ${ampm}`;
  };
  return `${formatTime(b.start_time)} - ${formatTime(b.end_time)}`;
};

const getPaymentStatusLabel = (b: Booking | null) => {
  if (!b) return "";
  switch (b.payment_status) {
    case "paid":
      return t("fullPayment");
    case "partially_paid":
      return t("depositPaid");
    case "pending":
      return t("paymentPending");
    default:
      return b.payment_status;
  }
};

const getPaymentStatusColor = (b: Booking | null) => {
  if (!b) return "bg-gray-100 text-gray-600";
  switch (b.payment_status) {
    case "paid":
      return "bg-[#ECFDF5] text-[#047857]";
    case "partially_paid":
      return "bg-[#ECFDF5] text-[#047857]";
    case "pending":
      return "bg-amber-50 text-amber-800";
    default:
      return "bg-gray-100 text-gray-600";
  }
};

const themeBaseLineLabel = (session: Booking) =>
  `${session.theme?.name} (${session.theme?.base_pax || 1} ${t("pax")})`;

const sessionHeading = (b: Booking, bIndex: number) => {
  if (packageBooking.value) {
    return t("packageSetOf")
      .replace("{n}", String(b.package_sequence || bIndex + 1))
      .replace("{m}", String(displayBookings.value.length));
  }
  return `${t("booking")} ${bIndex + 1}`;
};

const goHome = () => router.push("/");

const copyBookingNumber = async (value: string) => {
  try {
    await navigator.clipboard.writeText(value);
    copiedBookingNumber.value = value;
    window.setTimeout(() => {
      if (copiedBookingNumber.value === value) {
        copiedBookingNumber.value = null;
      }
    }, 1800);
  } catch {
    // ignore
  }
};

const copyAllBookingIds = async () => {
  const ids = displayBookings.value
    .map((b) => b.booking_number)
    .filter(Boolean)
    .join("\n");
  if (!ids) return;
  try {
    await navigator.clipboard.writeText(ids);
    copiedAllIds.value = true;
    window.setTimeout(() => {
      copiedAllIds.value = false;
    }, 1800);
  } catch {
    // ignore
  }
};

const pad2 = (n: number) => String(n).padStart(2, "0");

const toIcsDateTime = (dateStr: string, timeStr: string) => {
  const [y, m, d] = dateStr.split("-").map((part) => parseInt(part || "0", 10));
  const [hh, mm] = timeStr.split(":").map((part) => parseInt(part || "0", 10));
  return `${y}${pad2(m || 1)}${pad2(d || 1)}T${pad2(hh || 0)}${pad2(mm || 0)}00`;
};

const icsEscape = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");

const addToCalendar = () => {
  if (typeof window === "undefined" || displayBookings.value.length === 0) {
    return;
  }

  const studioName = studioStore.studio?.name || "Studio";
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z`;
  const events = displayBookings.value
    .map((session, index) => {
      const title = packageBooking.value
        ? `${packageBooking.value.name}: ${session.theme?.name || `Set ${index + 1}`}`
        : `${studioName}: ${session.theme?.name || t("booking")}`;
      const description = [
        `${t("bookingId")}: ${session.booking_number}`,
        session.customer_name ? `${t("name")}: ${session.customer_name}` : "",
      ]
        .filter(Boolean)
        .join("\\n");
      return [
        "BEGIN:VEVENT",
        `UID:${session.id}@sesifoto.my`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${toIcsDateTime(session.booking_date, session.start_time)}`,
        `DTEND:${toIcsDateTime(session.booking_date, session.end_time)}`,
        `SUMMARY:${icsEscape(title)}`,
        `DESCRIPTION:${icsEscape(description)}`,
        `LOCATION:${icsEscape(studioName)}`,
        "END:VEVENT",
      ].join("\r\n");
    })
    .join("\r\n");

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Sesifoto//Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    events,
    "END:VCALENDAR",
  ].join("\r\n");

  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${booking.value?.booking_number || "booking"}.ics`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
};

const getWhatsAppUrl = computed(() => {
  if (!studioStore.studio?.whatsapp || !booking.value) return "";
  const phone = studioStore.studio.whatsapp.replace(/[^0-9]/g, "");
  const ids = displayBookings.value
    .map((b) => b.booking_number)
    .filter(Boolean)
    .join(", ");
  const message = encodeURIComponent(
    `Hi, saya ingin mendapatkan butiran tempahan saya.\n\n` +
      `ID Tempahan: ${ids || booking.value.booking_number}\n` +
      `Nama: ${booking.value.customer_name}\n` +
      `Telefon: ${booking.value.customer_phone}`,
  );
  return `https://wa.me/${phone}?text=${message}`;
});
</script>

<template>
  <div class="bk-page bk-page--sticky-cta">
    <div class="bk-shell flex flex-1 flex-col pt-6 sm:pt-10">
      <div
        v-if="isLoading"
        class="flex flex-col items-center justify-center gap-3 py-20"
        role="status"
        aria-live="polite"
      >
        <Loader2 class="h-8 w-8 animate-spin text-gray-900" />
        <p class="text-sm text-gray-500">{{ t("loading") }}</p>
      </div>

      <div v-else-if="error" class="space-y-5 py-10 text-center">
        <h1 class="text-xl font-semibold text-gray-900">{{ t("error") }}</h1>
        <p class="text-sm text-gray-500">{{ error }}</p>
        <button type="button" class="bk-cta-primary" @click="goHome">
          <Home class="h-4 w-4" />
          {{ t("backToHome") }}
        </button>
      </div>

      <div
        v-else-if="booking"
        class="success-content w-full space-y-4"
      >
        <header
          class="rounded-2xl border border-[#E5E0D5] bg-white p-5 text-center shadow-[0_2px_10px_rgba(0,0,0,0.02)]"
        >
          <p class="text-sm text-gray-500">
            {{ studioStore.studio?.name }}
          </p>

          <div
            v-if="hasConfirmedPayment(booking)"
            class="success-check bk-success-mark mx-auto mt-3"
          >
            <div class="bk-success-mark-inner">
              <CheckCircle2 class="h-6 w-6" />
            </div>
          </div>
          <div
            v-else-if="isFailedOrCancelled(booking)"
            class="mx-auto mt-3 flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-600"
          >
            <Clock class="h-6 w-6" />
          </div>
          <div
            v-else
            class="mx-auto mt-3 flex h-12 w-12 items-center justify-center rounded-full bg-amber-50 text-amber-600"
          >
            <Loader2
              v-if="!paymentPollTimedOut || isVerifyingPayment"
              class="h-6 w-6 animate-spin"
            />
            <Clock v-else class="h-6 w-6" />
          </div>

          <div class="mt-3 space-y-2">
            <template v-if="hasConfirmedPayment(booking)">
              <h1 class="text-xl font-semibold text-gray-900 sm:text-2xl">
                {{ t("bookingSuccessful") }}
              </h1>
              <p class="mx-auto max-w-sm text-sm text-gray-500">
                {{ t("thankYouMessage") }}
              </p>
            </template>
            <template v-else-if="isFailedOrCancelled(booking)">
              <h1 class="text-xl font-semibold text-gray-900 sm:text-2xl">
                {{ t("paymentFailedStatus") }}
              </h1>
              <p class="mx-auto max-w-sm text-sm text-gray-500">
                {{ t("paymentFailedStatusDesc") }}
              </p>
            </template>
            <template v-else>
              <h1 class="text-xl font-semibold text-gray-900 sm:text-2xl">
                {{
                  paymentPollTimedOut
                    ? t("paymentNotConfirmedYet")
                    : t("confirmingPayment")
                }}
              </h1>
              <p class="mx-auto max-w-sm text-sm text-gray-500">
                {{
                  paymentPollTimedOut
                    ? t("paymentNotConfirmedYetDesc")
                    : t("confirmingPaymentMessage")
                }}
              </p>
              <button
                v-if="paymentPollTimedOut"
                type="button"
                class="mt-2 inline-flex items-center gap-1.5 rounded-xl border border-[#E5E0D5] bg-[#FAF8F4] px-4 py-2 text-xs font-medium text-neutral-900 hover:bg-[#F3EFE6]"
                :disabled="isVerifyingPayment"
                @click="
                  verifyAndRefreshBookings().then((b) => {
                    if (!hasAnyPendingPayment(b)) paymentPollTimedOut = false;
                  })
                "
              >
                <Loader2
                  v-if="isVerifyingPayment"
                  class="h-3.5 w-3.5 animate-spin"
                />
                {{ t("checkPaymentAgain") }}
              </button>
            </template>

            <div
              v-if="packagePillParts"
              class="inline-flex items-center gap-1.5 rounded-full bg-[#F3EFE6] px-3 py-1 text-xs font-medium text-[#5C5549]"
            >
              <span>{{ packagePillParts.mode }}</span>
              <span aria-hidden="true">·</span>
              <span>{{ packagePillParts.sessions }}</span>
            </div>
            <div
              v-else-if="isMultipleBookings"
              class="inline-flex items-center rounded-full bg-[#F3EFE6] px-3 py-1 text-xs font-medium text-[#5C5549]"
            >
              {{ displayBookings.length }} {{ t("sessionsBooked") }}
            </div>
            <div
              v-else
              class="inline-flex items-center gap-1.5"
            >
              <span class="font-mono text-xs tabular-nums text-gray-500">
                {{ booking.booking_number }}
              </span>
              <span
                :class="[
                  'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
                  getPaymentStatusColor(booking),
                ]"
              >
                {{ getPaymentStatusLabel(booking) }}
              </span>
            </div>
          </div>

          <div class="mt-4 grid grid-cols-2 gap-2">
            <button
              type="button"
              class="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-[#E5E0D5] bg-[#FAF8F4] px-3 text-sm font-medium text-neutral-900 transition-colors hover:bg-[#F3EFE6]"
              @click="copyAllBookingIds"
            >
              <Check
                v-if="copiedAllIds"
                class="h-4 w-4 shrink-0 text-[#15803D]"
              />
              <Copy v-else class="h-4 w-4 shrink-0" />
              <span class="truncate">{{
                copiedAllIds ? t("bookingIdCopied") : t("copyAllIds")
              }}</span>
            </button>
            <button
              type="button"
              class="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-[#E5E0D5] bg-[#FAF8F4] px-3 text-sm font-medium text-neutral-900 transition-colors hover:bg-[#F3EFE6]"
              @click="addToCalendar"
            >
              <CalendarPlus class="h-4 w-4 shrink-0" />
              <span class="truncate">{{ t("addToCalendar") }}</span>
            </button>
          </div>
        </header>

        <!-- Package: one shell, sets nested as schedule -->
        <section
          v-if="packageBooking && packagePayment"
          class="overflow-hidden rounded-2xl border border-[#E5E0D5] bg-white"
        >
          <div class="space-y-1.5 px-4 pt-4">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-base font-semibold text-gray-900">
                {{ packageBooking.name }}
              </h2>
              <span
                :class="[
                  'inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium',
                  getPaymentStatusColor(packagePayment.statusSource),
                ]"
              >
                {{ getPaymentStatusLabel(packagePayment.statusSource) }}
              </span>
            </div>
            <p class="text-xs text-gray-500">
              {{ packagePillParts?.sessions }}
              <span v-if="packageBooking.timingMode" aria-hidden="true"> · </span>
              <span v-if="packageBooking.timingMode === 'continuous'">
                {{ t("packageContinuous") }}
              </span>
              <span v-else-if="packageBooking.timingMode === 'separated'">
                {{ t("packageSeparated") }}
              </span>
            </p>
          </div>

          <div class="space-y-4 px-4 py-4">
            <div class="divide-y divide-[#E5E0D5] overflow-hidden rounded-xl border border-[#E5E0D5]">
              <article
                v-for="(b, bIndex) in packageBooking.sessions"
                :key="b.id"
                class="bg-white"
              >
                <button
                  type="button"
                  class="flex w-full items-start justify-between gap-3 px-3 py-3 text-left"
                  :aria-expanded="expandedIndex === bIndex"
                  @click="toggleAccordion(bIndex)"
                >
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-xs font-medium text-gray-500">
                        {{ sessionHeading(b, bIndex) }}
                        <span aria-hidden="true"> · </span>
                        <span class="font-mono tabular-nums">{{
                          b.booking_number
                        }}</span>
                      </span>
                      <button
                        type="button"
                        class="inline-flex items-center text-gray-400 hover:text-gray-700"
                        :aria-label="t('copyBookingId')"
                        @click.stop="copyBookingNumber(b.booking_number)"
                      >
                        <Check
                          v-if="copiedBookingNumber === b.booking_number"
                          class="h-3.5 w-3.5 text-[#15803D]"
                        />
                        <Copy v-else class="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <h3 class="truncate text-sm font-medium text-gray-900">
                      {{ b.theme?.name }}
                    </h3>
                    <p class="text-xs text-gray-500">
                      {{ getFormattedDate(b) }}
                      <span aria-hidden="true"> · </span>
                      <span class="tabular-nums">{{ getFormattedTime(b) }}</span>
                      <span aria-hidden="true"> · </span>
                      {{ b.pax_count || 0 }} {{ t("pax") }}
                    </p>
                  </div>
                  <ChevronDown
                    class="mt-1 h-5 w-5 shrink-0 text-gray-400 transition-transform duration-300"
                    :class="{ 'rotate-180': expandedIndex === bIndex }"
                  />
                </button>

                <div
                  class="grid transition-[grid-template-rows] duration-300 ease-in-out"
                  :class="
                    expandedIndex === bIndex
                      ? 'grid-rows-[1fr]'
                      : 'grid-rows-[0fr]'
                  "
                >
                  <div class="min-h-0 overflow-hidden">
                    <div class="space-y-3 px-3 pb-3">
                      <div
                        class="grid grid-cols-2 gap-3 rounded-xl bg-[#FAF8F4] p-3"
                      >
                        <div class="min-w-0">
                          <p class="text-[11px] text-gray-500">{{ t("date") }}</p>
                          <p class="truncate text-sm font-medium text-gray-900">
                            {{ getFormattedDate(b) }}
                          </p>
                        </div>
                        <div class="min-w-0">
                          <p class="text-[11px] text-gray-500">{{ t("time") }}</p>
                          <p
                            class="truncate text-sm font-medium tabular-nums text-gray-900"
                          >
                            {{ getFormattedTime(b) }}
                          </p>
                        </div>
                        <div class="min-w-0">
                          <p class="text-[11px] text-gray-500">
                            {{ t("numberOfGuests") }}
                          </p>
                          <p class="truncate text-sm font-medium text-gray-900">
                            {{ b.pax_count || 0 }} {{ t("pax") }}
                          </p>
                        </div>
                        <div class="min-w-0">
                          <p class="text-[11px] text-gray-500">Studio</p>
                          <p class="truncate text-sm font-medium text-gray-900">
                            {{ studioStore.studio?.name || "-" }}
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </article>
            </div>

            <section class="space-y-2">
              <h4 class="text-sm font-medium text-gray-900">
                {{ t("customerDetails") }}
              </h4>
              <dl class="space-y-2 text-sm">
                <div class="flex justify-between gap-3">
                  <dt class="text-gray-500">{{ t("name") }}</dt>
                  <dd class="text-right font-medium text-gray-900">
                    {{ packagePayment.customer.customer_name }}
                  </dd>
                </div>
                <div
                  v-if="packagePayment.customer.customer_phone"
                  class="flex justify-between gap-3"
                >
                  <dt class="text-gray-500">{{ t("phone") }}</dt>
                  <dd class="text-right font-medium tabular-nums text-gray-900">
                    {{ packagePayment.customer.customer_phone }}
                  </dd>
                </div>
                <div
                  v-if="packagePayment.customer.customer_email"
                  class="flex justify-between gap-3"
                >
                  <dt class="text-gray-500">{{ t("email") }}</dt>
                  <dd class="break-all text-right font-medium text-gray-900">
                    {{ packagePayment.customer.customer_email }}
                  </dd>
                </div>
                <div
                  v-if="packagePayment.customer.customer_notes"
                  class="border-t border-[#E5E0D5] pt-2"
                >
                  <dt class="mb-0.5 text-gray-500">{{ t("notes") }}</dt>
                  <dd class="text-gray-700">
                    {{ packagePayment.customer.customer_notes }}
                  </dd>
                </div>
              </dl>
            </section>

            <section
              v-if="
                hasConfirmedPayment(packagePayment.statusSource) &&
                (packagePayment.totalAmount ||
                  packagePayment.lineItems.length)
              "
              class="space-y-3 border-t border-dashed border-[#E5E0D5] pt-4"
            >
              <h4
                class="flex items-center gap-2 text-sm font-medium text-gray-900"
              >
                <Receipt class="h-4 w-4 text-gray-400" />
                {{ t("paymentSummary") }}
              </h4>

              <dl class="space-y-2 text-sm">
                <div
                  v-for="(item, index) in packagePayment.lineItems"
                  :key="`${item.label}-${index}`"
                  class="flex justify-between gap-3"
                >
                  <dt class="min-w-0 text-gray-500">{{ item.label }}</dt>
                  <dd class="shrink-0 tabular-nums font-medium text-gray-900">
                    {{
                      item.amount < 0
                        ? `-${formatAmount(Math.abs(item.amount))}`
                        : formatAmount(item.amount)
                    }}
                  </dd>
                </div>

                <div
                  v-if="packagePayment.discountAmount > 0"
                  class="flex justify-between gap-3 border-t border-[#E5E0D5] pt-2"
                >
                  <dt class="text-[#15803D]">
                    {{ t("discount") }}
                    <span v-if="packagePayment.couponCode"
                      >({{ packagePayment.couponCode }})</span
                    >
                  </dt>
                  <dd class="shrink-0 tabular-nums font-medium text-[#15803D]">
                    -{{ formatAmount(packagePayment.discountAmount) }}
                  </dd>
                </div>
              </dl>

              <div
                class="flex items-baseline justify-between border-t border-[#E5E0D5] pt-3"
              >
                <span class="text-base font-medium text-gray-900">{{
                  t("total")
                }}</span>
                <span class="text-lg font-semibold tabular-nums text-gray-900">{{
                  formatAmount(packagePayment.totalAmount)
                }}</span>
              </div>

              <div
                v-if="
                  packagePayment.depositAmount > 0 &&
                  packagePayment.depositAmount < packagePayment.totalAmount
                "
                class="flex items-center justify-between gap-3 text-sm"
              >
                <span class="font-medium text-[#15803D]">{{
                  t("depositPaid")
                }}</span>
                <span class="tabular-nums font-medium text-[#15803D]">{{
                  formatAmount(packagePayment.depositAmount)
                }}</span>
              </div>

              <div
                v-if="packagePayment.balanceAmount > 0"
                class="flex items-center justify-between gap-3 text-sm"
              >
                <span
                  class="flex items-center gap-2 font-medium text-[#1A1A1A]"
                >
                  {{ t("balanceDueAtStudio") }}
                  <span
                    class="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
                  >
                    {{ t("payAtStudio") }}
                  </span>
                </span>
                <span class="tabular-nums font-semibold text-[#1A1A1A]">{{
                  formatAmount(packagePayment.balanceAmount)
                }}</span>
              </div>

              <p
                v-if="packagePayment.chipFeePaid > 0"
                class="text-xs text-gray-400"
              >
                {{ t("inclTransactionFee") }}:
                <span class="tabular-nums">{{
                  formatAmount(packagePayment.chipFeePaid)
                }}</span>
              </p>
            </section>
          </div>
        </section>

        <!-- Standalone / cart sessions (not a package) -->
        <div v-if="standaloneBookings.length" class="space-y-3">
          <article
            v-for="(b, bIndex) in standaloneBookings"
            :key="b.id"
            class="overflow-hidden rounded-2xl border border-[#E5E0D5] bg-white"
          >
            <button
              v-if="isMultipleBookings"
              type="button"
              class="flex w-full items-start justify-between gap-3 px-4 py-3.5 text-left"
              :aria-expanded="expandedIndex === bIndex"
              @click="toggleAccordion(bIndex)"
            >
              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-xs font-medium text-gray-500">
                    {{ sessionHeading(b, bIndex) }}
                    <span aria-hidden="true"> · </span>
                    <span class="font-mono tabular-nums">{{
                      b.booking_number
                    }}</span>
                  </span>
                  <button
                    type="button"
                    class="inline-flex items-center text-gray-400 hover:text-gray-700"
                    :aria-label="t('copyBookingId')"
                    @click.stop="copyBookingNumber(b.booking_number)"
                  >
                    <Check
                      v-if="copiedBookingNumber === b.booking_number"
                      class="h-3.5 w-3.5 text-[#15803D]"
                    />
                    <Copy v-else class="h-3.5 w-3.5" />
                  </button>
                  <span
                    :class="[
                      'inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium',
                      getPaymentStatusColor(b),
                    ]"
                  >
                    {{ getPaymentStatusLabel(b) }}
                  </span>
                </div>
                <h3 class="truncate text-base font-medium text-gray-900">
                  {{ b.theme?.name }}
                </h3>
              </div>
              <ChevronDown
                class="mt-1 h-5 w-5 shrink-0 text-gray-400 transition-transform duration-300"
                :class="{ 'rotate-180': expandedIndex === bIndex }"
              />
            </button>

            <div v-else class="space-y-1.5 px-4 pt-4">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-mono text-xs tabular-nums text-gray-500">
                  {{ b.booking_number }}
                </span>
                <button
                  type="button"
                  class="inline-flex items-center text-gray-400 hover:text-gray-700"
                  :aria-label="t('copyBookingId')"
                  @click="copyBookingNumber(b.booking_number)"
                >
                  <Check
                    v-if="copiedBookingNumber === b.booking_number"
                    class="h-3.5 w-3.5 text-[#15803D]"
                  />
                  <Copy v-else class="h-3.5 w-3.5" />
                </button>
                <span
                  :class="[
                    'inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium',
                    getPaymentStatusColor(b),
                  ]"
                >
                  {{ getPaymentStatusLabel(b) }}
                </span>
              </div>
              <h3 class="truncate text-base font-medium text-gray-900">
                {{ b.theme?.name }}
              </h3>
            </div>

            <div
              class="grid transition-[grid-template-rows] duration-300 ease-in-out"
              :class="
                !isMultipleBookings || expandedIndex === bIndex
                  ? 'grid-rows-[1fr]'
                  : 'grid-rows-[0fr]'
              "
            >
              <div class="min-h-0 overflow-hidden">
                <div
                  class="space-y-4 px-4 pb-4"
                  :class="isMultipleBookings ? 'pt-1' : 'pt-3'"
                >
                  <div
                    class="grid grid-cols-2 gap-3 rounded-xl bg-[#FAF8F4] p-3"
                  >
                    <div class="min-w-0">
                      <p class="text-[11px] text-gray-500">{{ t("date") }}</p>
                      <p class="truncate text-sm font-medium text-gray-900">
                        {{ getFormattedDate(b) }}
                      </p>
                    </div>
                    <div class="min-w-0">
                      <p class="text-[11px] text-gray-500">{{ t("time") }}</p>
                      <p
                        class="truncate text-sm font-medium tabular-nums text-gray-900"
                      >
                        {{ getFormattedTime(b) }}
                      </p>
                    </div>
                    <div class="min-w-0">
                      <p class="text-[11px] text-gray-500">
                        {{ t("numberOfGuests") }}
                      </p>
                      <p class="truncate text-sm font-medium text-gray-900">
                        {{ b.pax_count || 0 }} {{ t("pax") }}
                      </p>
                    </div>
                    <div class="min-w-0">
                      <p class="text-[11px] text-gray-500">Studio</p>
                      <p class="truncate text-sm font-medium text-gray-900">
                        {{ studioStore.studio?.name || "-" }}
                      </p>
                    </div>
                  </div>

                  <section class="space-y-2">
                    <h4 class="text-sm font-medium text-gray-900">
                      {{ t("customerDetails") }}
                    </h4>
                    <dl class="space-y-2 text-sm">
                      <div class="flex justify-between gap-3">
                        <dt class="text-gray-500">{{ t("name") }}</dt>
                        <dd class="text-right font-medium text-gray-900">
                          {{ b.customer_name }}
                        </dd>
                      </div>
                      <div
                        v-if="b.customer_phone"
                        class="flex justify-between gap-3"
                      >
                        <dt class="text-gray-500">{{ t("phone") }}</dt>
                        <dd
                          class="text-right font-medium tabular-nums text-gray-900"
                        >
                          {{ b.customer_phone }}
                        </dd>
                      </div>
                      <div
                        v-if="b.customer_email"
                        class="flex justify-between gap-3"
                      >
                        <dt class="text-gray-500">{{ t("email") }}</dt>
                        <dd class="break-all text-right font-medium text-gray-900">
                          {{ b.customer_email }}
                        </dd>
                      </div>
                      <div
                        v-if="b.customer_notes"
                        class="border-t border-[#E5E0D5] pt-2"
                      >
                        <dt class="mb-0.5 text-gray-500">{{ t("notes") }}</dt>
                        <dd class="text-gray-700">{{ b.customer_notes }}</dd>
                      </div>
                    </dl>
                  </section>

                  <section
                    v-if="
                      hasConfirmedPayment(b) &&
                      (b.total_amount ||
                        b.base_price ||
                        b.extra_pax_fee ||
                        (b.addons && b.addons.length))
                    "
                    class="space-y-3 border-t border-dashed border-[#E5E0D5] pt-4"
                  >
                    <h4
                      class="flex items-center gap-2 text-sm font-medium text-gray-900"
                    >
                      <Receipt class="h-4 w-4 text-gray-400" />
                      {{ t("paymentSummary") }}
                    </h4>

                    <dl class="space-y-2 text-sm">
                      <div class="flex justify-between gap-3">
                        <dt class="min-w-0 text-gray-500">
                          {{ themeBaseLineLabel(b) }}
                        </dt>
                        <dd
                          class="shrink-0 tabular-nums font-medium text-gray-900"
                        >
                          {{ formatAmount(b.base_price) }}
                        </dd>
                      </div>

                      <div
                        v-if="b.extra_pax_fee && b.extra_pax_fee > 0"
                        class="flex justify-between gap-3"
                      >
                        <dt class="text-gray-500">
                          {{
                            t("extraPaxCount").replace(
                              "{n}",
                              String(
                                Math.max(
                                  0,
                                  b.pax_count - (b.theme?.base_pax || 1),
                                ),
                              ),
                            )
                          }}
                        </dt>
                        <dd
                          class="shrink-0 tabular-nums font-medium text-gray-900"
                        >
                          {{ formatAmount(b.extra_pax_fee) }}
                        </dd>
                      </div>

                      <div
                        v-if="
                          b.special_pricing_applied &&
                          b.special_pricing_applied !== 0
                        "
                        class="flex justify-between gap-3"
                      >
                        <dt class="text-gray-500">
                          {{ b.special_pricing_label || t("specialPrice") }}
                        </dt>
                        <dd
                          class="shrink-0 tabular-nums font-medium text-gray-900"
                        >
                          {{ b.special_pricing_applied > 0 ? "+" : ""
                          }}{{ formatAmount(b.special_pricing_applied) }}
                        </dd>
                      </div>

                      <div
                        v-for="addon in b.addons"
                        :key="addon.addon.name"
                        class="flex justify-between gap-3"
                      >
                        <dt class="text-gray-500">
                          {{ addon.addon.name }} × {{ addon.quantity }}
                        </dt>
                        <dd
                          class="shrink-0 tabular-nums font-medium text-gray-900"
                        >
                          {{ formatAmount(addon.price_at_booking) }}
                        </dd>
                      </div>

                      <div
                        v-if="b.discount_amount && b.discount_amount > 0"
                        class="flex justify-between gap-3 border-t border-[#E5E0D5] pt-2"
                      >
                        <dt class="text-[#15803D]">
                          {{ t("discount") }}
                          <span v-if="b.coupon_code"
                            >({{ b.coupon_code }})</span
                          >
                        </dt>
                        <dd
                          class="shrink-0 tabular-nums font-medium text-[#15803D]"
                        >
                          -{{ formatAmount(b.discount_amount) }}
                        </dd>
                      </div>
                    </dl>

                    <div
                      v-if="b.total_amount"
                      class="flex items-baseline justify-between border-t border-[#E5E0D5] pt-3"
                    >
                      <span class="text-base font-medium text-gray-900">{{
                        t("total")
                      }}</span>
                      <span
                        class="text-lg font-semibold tabular-nums text-gray-900"
                        >{{ formatAmount(b.total_amount) }}</span
                      >
                    </div>

                    <div
                      v-if="
                        b.deposit_amount && b.deposit_amount < b.total_amount
                      "
                      class="flex items-center justify-between gap-3 text-sm"
                    >
                      <span class="font-medium text-[#15803D]">{{
                        t("depositPaid")
                      }}</span>
                      <span class="tabular-nums font-medium text-[#15803D]">{{
                        formatAmount(b.deposit_amount)
                      }}</span>
                    </div>

                    <div
                      v-if="b.balance_amount && b.balance_amount > 0"
                      class="flex items-center justify-between gap-3 text-sm"
                    >
                      <span
                        class="flex items-center gap-2 font-medium text-[#1A1A1A]"
                      >
                        {{ t("balanceDueAtStudio") }}
                        <span
                          class="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
                        >
                          {{ t("payAtStudio") }}
                        </span>
                      </span>
                      <span class="tabular-nums font-semibold text-[#1A1A1A]">{{
                        formatAmount(b.balance_amount)
                      }}</span>
                    </div>
                  </section>

                  <section
                    v-if="
                      bookingQrUrl &&
                      isCelebratoryPayment(b) &&
                      !isMultipleBookings
                    "
                    class="space-y-3 border-t border-dashed border-[#E5E0D5] pt-4 text-center"
                  >
                    <h4
                      class="flex items-center justify-center gap-2 text-sm font-medium text-gray-900"
                    >
                      <QrCode class="h-4 w-4 text-gray-400" />
                      {{ t("bookingQrCode") }}
                    </h4>
                    <img
                      :src="bookingQrUrl"
                      :alt="t('bookingQrCode')"
                      class="mx-auto h-36 w-36 rounded-lg border border-[#E5E0D5] bg-white p-2"
                    />
                    <p class="text-xs text-gray-500">
                      {{ t("bookingQrCodeDesc") }}
                    </p>
                  </section>
                </div>
              </div>
            </div>
          </article>
        </div>

        <section
          v-if="
            bookingQrUrl &&
            isCelebratoryPayment(booking) &&
            (packageBooking || isMultipleBookings)
          "
          class="space-y-3 rounded-2xl border border-[#E5E0D5] bg-white p-4 text-center"
        >
          <h4
            class="flex items-center justify-center gap-2 text-sm font-medium text-gray-900"
          >
            <QrCode class="h-4 w-4 text-gray-400" />
            {{ t("bookingQrCode") }}
          </h4>
          <img
            :src="bookingQrUrl"
            :alt="t('bookingQrCode')"
            class="mx-auto h-36 w-36 rounded-lg border border-[#E5E0D5] bg-white p-2"
          />
          <p class="text-xs text-gray-500">
            {{ t("bookingQrCodeDesc") }}
          </p>
        </section>

        <section
          class="space-y-3 rounded-2xl border border-[#E5E0D5] bg-white p-4"
        >
          <h2 class="text-sm font-medium text-gray-900">
            {{ t("whatNext") }}
          </h2>
          <ul class="space-y-3">
            <li class="flex gap-3">
              <span
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F3EFE6] text-neutral-800"
              >
                <Camera class="h-4 w-4" />
              </span>
              <div class="min-w-0 pt-0.5">
                <p class="text-sm font-medium text-gray-900">
                  {{ t("saveBookingId") }}
                </p>
                <p class="text-xs leading-snug text-gray-500">
                  {{ t("saveBookingIdDesc") }}
                </p>
              </div>
            </li>
            <li class="flex gap-3">
              <span
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F3EFE6] text-neutral-800"
              >
                <Clock class="h-4 w-4" />
              </span>
              <div class="min-w-0 pt-0.5">
                <p class="text-sm font-medium text-gray-900">
                  {{ t("arriveOnTime") }}
                </p>
                <p class="text-xs leading-snug text-gray-500">
                  {{ t("arriveOnTimeDesc") }}
                </p>
              </div>
            </li>
            <li
              v-if="
                (packagePayment
                  ? packagePayment.balanceAmount
                  : booking.balance_amount) > 0 &&
                (packagePayment?.statusSource || booking).payment_status ===
                  'partially_paid'
              "
              class="flex gap-3"
            >
              <span
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F3EFE6] text-neutral-800"
              >
                <CreditCard class="h-4 w-4" />
              </span>
              <div class="min-w-0 pt-0.5">
                <p class="text-sm font-medium text-gray-900">
                  {{ t("bringPayment") }}
                </p>
                <p class="text-xs leading-snug text-gray-500">
                  {{ t("bringPaymentDesc") }}
                </p>
              </div>
            </li>
            <li class="flex gap-3">
              <span
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#F3EFE6] text-neutral-800"
              >
                <MessageCircle class="h-4 w-4" />
              </span>
              <div class="min-w-0 pt-0.5">
                <p class="text-sm font-medium text-gray-900">
                  {{ t("questions") }}
                </p>
                <a
                  v-if="getWhatsAppUrl"
                  :href="getWhatsAppUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 text-xs font-medium text-neutral-900 underline underline-offset-2"
                >
                  {{ t("whatsappStudio") }}
                  <ArrowUpRight class="h-3.5 w-3.5" />
                </a>
                <p v-else class="text-xs leading-snug text-gray-500">
                  {{ t("questionsDesc") }}
                </p>
              </div>
            </li>
          </ul>
          <p
            class="border-t border-[#E5E0D5] pt-3 text-center text-xs text-gray-400"
          >
            {{ t("checkWhatsAppForConfirmation") }}
          </p>
        </section>
      </div>
    </div>

    <div class="pb-24 opacity-75">
      <PoweredBySesifoto class="py-8" />
    </div>

    <div
      v-if="booking && !isLoading && !error"
      class="bk-sticky-bar success-sticky-bar"
    >
      <div class="bk-sticky-bar-inner">
        <button
          type="button"
          class="bk-cta-secondary shrink-0"
          :aria-label="t('backToHome')"
          @click="goHome"
        >
          <Home class="h-5 w-5" />
        </button>
        <a
          v-if="getWhatsAppUrl"
          :href="getWhatsAppUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="bk-cta-primary flex-1"
        >
          <MessageCircle class="h-4 w-4 shrink-0" />
          <span class="truncate">{{ t("getDetailsInWhatsApp") }}</span>
        </a>
        <button
          v-else
          type="button"
          class="bk-cta-primary flex-1"
          @click="goHome"
        >
          <span>{{ t("backToHome") }}</span>
          <Home class="h-4 w-4" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.success-content {
  animation: success-rise 0.5s cubic-bezier(0.16, 1, 0.3, 1) both;
}

.success-check {
  animation: success-pop 0.5s cubic-bezier(0.22, 1, 0.36, 1) 0.05s both;
}

.success-sticky-bar {
  border-color: #e5e0d5;
  background: rgb(250 248 244 / 0.9);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

@keyframes success-rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes success-pop {
  from {
    opacity: 0;
    transform: scale(0.75);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .success-content,
  .success-check {
    animation: none;
  }
}
</style>
