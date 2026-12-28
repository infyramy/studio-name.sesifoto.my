<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import { useRouter } from "vue-router";
import QRCode from "qrcode";
import { useStudioStore } from "@/stores/studio";
import { api } from "@/services/api";
import { format } from "date-fns";
import { useTranslation } from "@/composables/useTranslation";
import { sanitizeExternalHttpUrl } from "@/utils/url";
import PoweredBySesifoto from "@/components/PoweredBySesifoto.vue";
import {
  ArrowLeft,
  ChevronDown,
  Calendar,
  Clock,
  Users,
  MessageCircle,
  RefreshCw,
  AlertCircle,
  Loader2,
  Receipt,
  QrCode,
  Copy,
  Check,
  CalendarPlus,
  ExternalLink,
  Images,
} from "lucide-vue-next";

const router = useRouter();
const studioStore = useStudioStore();
const { t } = useTranslation();

// Form State
const bookingId = ref("");
const phone = ref("");
const isLoading = ref(false);
const error = ref("");
const foundBooking = ref<any>(null);

// Country codes for phone input
const countryCodes = [
  { code: "+60", label: "MY", flag: "🇲🇾" },
  { code: "+65", label: "SG", flag: "🇸🇬" },
];
const selectedCountryCode = ref("+60");
const localPhone = ref("");
const isCountryDropdownOpen = ref(false);
const countryDropdownRef = ref<HTMLElement | null>(null);

function toggleCountryDropdown(event: Event) {
  event.stopPropagation();
  isCountryDropdownOpen.value = !isCountryDropdownOpen.value;
}

function selectCountry(code: string) {
  selectedCountryCode.value = code;
  isCountryDropdownOpen.value = false;
}

// Close dropdown when clicking outside
function onDocumentClick() {
  isCountryDropdownOpen.value = false;
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
});

onUnmounted(() => {
  document.removeEventListener("click", onDocumentClick);
});

// Sync localPhone/countryCode TO phone
watch([selectedCountryCode, localPhone], () => {
  let cleanLocal = localPhone.value.trim().replace(/[\s-]/g, "");

  // Smart Clean for storage too
  if (cleanLocal.startsWith("0")) cleanLocal = cleanLocal.substring(1);
  if (selectedCountryCode.value === "+60") {
    if (cleanLocal.startsWith("60")) cleanLocal = cleanLocal.substring(2);
    else if (cleanLocal.startsWith("+60")) cleanLocal = cleanLocal.substring(3);
  } else if (selectedCountryCode.value === "+65") {
    if (cleanLocal.startsWith("65")) cleanLocal = cleanLocal.substring(2);
    else if (cleanLocal.startsWith("+65")) cleanLocal = cleanLocal.substring(3);
  }

  phone.value = `${selectedCountryCode.value}${cleanLocal}`;
  // Clear error if related to phone
  if (error.value && error.value.includes(t("phoneNumber"))) {
    error.value = "";
  }
});

// Sync phone FROM existing value
watch(
  phone,
  (newVal) => {
    if (!newVal) {
      localPhone.value = "";
      return;
    }
    // Avoid infinite loop
    let cleanLocal = localPhone.value.trim();
    if (cleanLocal.startsWith("0")) cleanLocal = cleanLocal.substring(1);
    // Note: We don't strip country code here as we want to detect it for selection

    if (newVal === `${selectedCountryCode.value}${cleanLocal}`) return;

    if (newVal.startsWith("+60")) {
      selectedCountryCode.value = "+60";
      localPhone.value = newVal.slice(3);
    } else if (newVal.startsWith("+65")) {
      selectedCountryCode.value = "+65";
      localPhone.value = newVal.slice(3);
    } else {
      localPhone.value = newVal;
    }
  },
  { immediate: true },
);

const validateForm = () => {
  error.value = "";

  if (!bookingId.value.trim()) {
    error.value = t("bookingId") + " " + t("required").toLowerCase();
    return false;
  }

  if (!localPhone.value || localPhone.value.trim() === "") {
    error.value = t("phoneNumber") + " " + t("required").toLowerCase();
    return false;
  }

  // Smart Cleaning Logic
  let cleanLocal = localPhone.value.replace(/[\s-]/g, "");

  if (cleanLocal.startsWith("0")) cleanLocal = cleanLocal.substring(1);

  if (selectedCountryCode.value === "+60") {
    if (cleanLocal.startsWith("60")) cleanLocal = cleanLocal.substring(2);
    else if (cleanLocal.startsWith("+60")) cleanLocal = cleanLocal.substring(3);
  } else if (selectedCountryCode.value === "+65") {
    if (cleanLocal.startsWith("65")) cleanLocal = cleanLocal.substring(2);
    else if (cleanLocal.startsWith("+65")) cleanLocal = cleanLocal.substring(3);
  }

  if (selectedCountryCode.value === "+60") {
    // Malaysian format: 9-10 digits (excluding +60), starts with 1
    const myRegex = /^1[0-9]-*[0-9]{7,8}$/;
    if (!myRegex.test(cleanLocal)) {
      error.value = t("pleaseEnterValidPhone");
      return false;
    }
  } else if (selectedCountryCode.value === "+65") {
    // Singapore format: 8 digits, starts with 3, 5, 6, 8, 9
    const sgRegex = /^[35689][0-9]{7}$/;
    if (!sgRegex.test(cleanLocal)) {
      error.value = t("pleaseEnterValidPhone");
      return false;
    }
  }

  return true;
};

const searchBooking = async () => {
  if (!validateForm()) return;

  isLoading.value = true;
  error.value = "";
  foundBooking.value = null;

  try {
    // Normalize phone number
    const normalizedPhone = phone.value.replace(/[\s-]/g, "");

    // Call API to lookup booking scoped to current studio
    const booking = await api.lookupBooking(
      bookingId.value.trim(),
      normalizedPhone,
      studioStore.studio?.slug,
    );

    if (!booking) {
      error.value = t("bookingNotFoundCheckDetails");
      return;
    }

    foundBooking.value = booking;
  } catch (err) {
    error.value = t("bookingNotFoundCheckDetails");
  } finally {
    isLoading.value = false;
  }
};

const formattedDate = computed(() => {
  if (!foundBooking.value?.booking_date) return "";
  try {
    const clean = foundBooking.value.booking_date.slice(0, 10);
    return format(new Date(`${clean}T00:00:00`), "d MMMM yyyy");
  } catch {
    return foundBooking.value.booking_date;
  }
});

const formattedTime = computed(() => {
  if (!foundBooking.value) return "";
  const formatTime = (time: string | undefined) => {
    if (!time) return "";
    const [hours, minutes] = time.split(":");
    const h = parseInt(hours || "0");
    const ampm = h >= 12 ? "PM" : "AM";
    const hour12 = h % 12 || 12;
    return `${hour12}:${minutes || "00"} ${ampm}`;
  };
  return `${formatTime(foundBooking.value.start_time)} - ${formatTime(
    foundBooking.value.end_time,
  )}`;
});

const formattedCreatedDate = computed(() => {
  if (!foundBooking.value?.created_at) return "";
  try {
    return format(
      new Date(foundBooking.value.created_at),
      "d MMM yyyy, h:mm a",
    );
  } catch {
    return "";
  }
});

// Format amount from sen to RM
const formatAmount = (amountInSen: number | undefined): string => {
  if (!amountInSen) return "RM 0.00";
  const amountInRM = amountInSen / 100;
  return `RM ${amountInRM.toFixed(2)}`;
};

const getStatusBadge = (status?: string) => {
  switch (status) {
    case "confirmed":
      return {
        text: t("confirmed"),
        class: "bg-green-100 text-green-800 border-green-200",
      };
    case "undelivered":
      return {
        text: t("undelivered"),
        class: "bg-amber-100 text-amber-800 border-amber-200",
      };
    case "pending_payment":
    case "cart_hold":
      return {
        text: t("paymentPending"),
        class: "bg-yellow-100 text-yellow-800 border-yellow-200",
      };
    case "cancelled":
      return {
        text: t("cancelled"),
        class: "bg-red-100 text-red-800 border-red-200",
      };
    case "completed":
      return {
        text: t("completed"),
        class: "bg-blue-100 text-blue-800 border-blue-200",
      };
    default:
      return {
        text: t("pending"),
        class: "bg-gray-100 text-gray-800 border-gray-200",
      };
  }
};

const getPaymentStatusBadge = (status?: string) => {
  switch (status) {
    case "paid":
      return {
        text: t("fullPayment"),
        class: "bg-green-100 text-green-700",
      };
    case "partially_paid":
      return {
        text: t("depositPaid"),
        class: "bg-blue-100 text-blue-700",
      };
    case "pending":
      return {
        text: t("paymentPending"),
        class: "bg-amber-100 text-amber-700",
      };
    default:
      return {
        text: t("pending"),
        class: "bg-gray-100 text-gray-600",
      };
  }
};

const bookingQrUrl = ref("");

watch(
  () => [foundBooking.value?.check_in_token, foundBooking.value?.payment_status],
  async ([token, paymentStatus]) => {
    const canShowQr =
      Boolean(token) &&
      (paymentStatus === "paid" || paymentStatus === "partially_paid");
    if (!canShowQr || typeof window === "undefined") {
      bookingQrUrl.value = "";
      return;
    }
    const checkInUrl = new URL(
      `https://office.sesifoto.my/studio/bookings/check-in?token=${encodeURIComponent(String(token))}`,
    ).toString();
    bookingQrUrl.value = await QRCode.toDataURL(checkInUrl, {
      margin: 1,
      width: 220,
    });
  },
);

const reset = () => {
  bookingId.value = "";
  phone.value = "";
  foundBooking.value = null;
  bookingQrUrl.value = "";
  error.value = "";
};

const deliveryLinks = computed(() => {
  const booking = foundBooking.value;
  if (!booking) return [] as Array<{ key: string; label?: string; url: string }>;

  if (
    booking.booking_status === "cancelled" ||
    booking.booking_status === "cart_hold"
  ) {
    return [];
  }

  if (Array.isArray(booking.package_sessions) && booking.package_sessions.length > 0) {
    const sessionItems = booking.package_sessions
      .map((session: any, index: number) => {
        if (
          session.booking_status === "cancelled" ||
          session.booking_status === "cart_hold"
        ) {
          return null;
        }
        const safeUrl = sanitizeExternalHttpUrl(session.photos_link);
        if (!safeUrl) return null;
        const setLabel = t("packageSetOf")
          .replace("{n}", String(session.package_sequence || index + 1))
          .replace("{m}", String(booking.package_sessions.length));
        return {
          key: session.id || String(index),
          label: session.theme_name ? `${setLabel} · ${session.theme_name}` : setLabel,
          url: safeUrl,
        };
      })
      .filter((item: any): item is { key: string; label: string; url: string } => Boolean(item));

    if (sessionItems.length > 0) {
      return sessionItems;
    }
  }

  const safePrimaryUrl = sanitizeExternalHttpUrl(booking.photos_link);
  if (!safePrimaryUrl) return [];

  return [{ key: booking.id || "primary", url: safePrimaryUrl }];
});

const getWhatsAppUrl = computed(() => {
  if (!studioStore.studio?.whatsapp || !foundBooking.value) return "";
  const phoneNum = studioStore.studio.whatsapp.replace(/[^0-9]/g, "");
  const message = encodeURIComponent(
    `Hi, saya ingin bertanya tentang tempahan saya.\n\n` +
      `ID Tempahan: ${foundBooking.value.booking_number}\n` +
      `Nama: ${foundBooking.value.customer_name}`,
  );
  return `https://wa.me/${phoneNum}?text=${message}`;
});

const copiedBookingNumber = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

const copyBookingNumber = async () => {
  const num = foundBooking.value?.booking_number;
  if (!num || typeof navigator === "undefined" || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(num);
    copiedBookingNumber.value = true;
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copiedBookingNumber.value = false;
    }, 2000);
  } catch {
    // Ignore clipboard permission errors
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
  if (typeof window === "undefined" || !foundBooking.value) return;

  const b = foundBooking.value;
  const studioName = studioStore.studio?.name || "Studio";
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z`;

  const sessions = b.package_sessions?.length
    ? b.package_sessions
    : [
        {
          id: b.id,
          theme_name: b.theme?.name || t("booking"),
          booking_date: b.booking_date,
          start_time: b.start_time,
          end_time: b.end_time,
        },
      ];

  const events = sessions
    .map((session: any, index: number) => {
      const title = b.package_name
        ? `${b.package_name}: ${session.theme_name || `Set ${index + 1}`}`
        : `${studioName}: ${session.theme_name || t("booking")}`;
      const description = [
        `${t("bookingId")}: ${b.booking_number}`,
        b.customer_name ? `${t("name")}: ${b.customer_name}` : "",
      ]
        .filter(Boolean)
        .join("\\n");
      return [
        "BEGIN:VEVENT",
        `UID:${session.id || b.id}@sesifoto.my`,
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
  anchor.download = `${b.booking_number || "booking"}.ics`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
};

onUnmounted(() => {
  if (copyResetTimer) clearTimeout(copyResetTimer);
});

</script>

<template>
  <div class="bk-page">
    <header class="sticky top-0 z-40">
      <div class="bk-header-bar">
        <div class="mx-auto flex h-14 max-w-md items-center gap-3 px-4 sm:px-6">
          <button
            type="button"
            class="-ml-2 flex h-10 w-10 items-center justify-center rounded-full text-gray-900 transition-colors hover:bg-gray-100"
            :aria-label="t('back')"
            @click="router.back()"
          >
            <ArrowLeft class="h-5 w-5" />
          </button>
          <h1 class="truncate text-base font-medium text-gray-900">
            {{ t("checkBooking") }}
          </h1>
        </div>
      </div>
    </header>

    <main class="bk-shell flex flex-1 flex-col py-6 sm:py-8">
      <!-- Search form -->
      <div v-if="!foundBooking" class="my-auto w-full space-y-6">
        <div class="space-y-1">
          <h2 class="text-xl font-semibold text-gray-900">
            {{ t("checkYourBooking") }}
          </h2>
          <p class="text-sm text-gray-500">
            {{ t("enterBookingDetailsToCheckStatus") }}
          </p>
        </div>

        <form class="space-y-5" @submit.prevent="searchBooking">
          <div class="space-y-1.5">
            <label for="bookingId" class="bk-label">
              {{ t("bookingId") }}
            </label>
            <input
              id="bookingId"
              v-model="bookingId"
              type="text"
              required
              autocomplete="off"
              class="bk-input"
              :placeholder="t('enterBookingId')"
            />
            <p class="bk-hint">
              {{ t("bookingIdSentToWhatsApp") }}
            </p>
          </div>

          <div class="space-y-1.5">
            <label for="phone" class="bk-label">
              {{ t("phoneNumber") }}
            </label>
            <div class="flex gap-2">
              <div ref="countryDropdownRef" class="relative w-28 shrink-0">
                <button
                  type="button"
                  class="bk-select"
                  :aria-label="t('code') || 'Code'"
                  :aria-expanded="isCountryDropdownOpen"
                  @click="toggleCountryDropdown"
                >
                  <span class="flex items-center gap-1.5">
                    <span>{{
                      countryCodes.find((c) => c.code === selectedCountryCode)
                        ?.flag
                    }}</span>
                    <span class="tabular-nums">{{ selectedCountryCode }}</span>
                  </span>
                  <ChevronDown class="h-4 w-4 text-gray-400" />
                </button>

                <div
                  v-if="isCountryDropdownOpen"
                  class="absolute left-0 top-full z-50 mt-1 w-full overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg"
                >
                  <button
                    v-for="country in countryCodes"
                    :key="country.code"
                    type="button"
                    class="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-gray-700 transition-colors hover:bg-gray-50"
                    @click="selectCountry(country.code)"
                  >
                    <span>{{ country.flag }}</span>
                    <span class="tabular-nums">{{ country.code }}</span>
                  </button>
                </div>
              </div>

              <input
                id="phone"
                v-model="localPhone"
                type="tel"
                required
                autocomplete="tel-national"
                class="bk-input bk-input--flex"
                :placeholder="t('enterPhone')"
              />
            </div>
          </div>

          <div
            v-if="error"
            class="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-sm text-red-600"
          >
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{{ error }}</span>
          </div>

          <button
            type="submit"
            class="bk-cta-primary w-full"
            :disabled="isLoading"
          >
            <Loader2 v-if="isLoading" class="h-4 w-4 animate-spin" />
            <span>{{ isLoading ? t("checking") : t("checkNow") }}</span>
          </button>
        </form>
      </div>

      <!-- Result -->
      <div v-else class="space-y-4 pb-8">
        <!-- Card 1: Session & Booking Info -->
        <section class="space-y-4 rounded-2xl border border-[#E5E0D5] bg-white p-4">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <p class="text-xs text-gray-500">{{ t("bookingId") }}</p>
              <div class="flex items-center gap-1.5">
                <p class="tabular-nums font-mono text-lg font-bold text-gray-900">
                  {{ foundBooking.booking_number }}
                </p>
                <button
                  type="button"
                  class="inline-flex h-7 w-7 items-center justify-center rounded-md text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700"
                  :aria-label="t('bookingId')"
                  @click="copyBookingNumber"
                >
                  <Check
                    v-if="copiedBookingNumber"
                    class="h-3.5 w-3.5 text-green-600"
                  />
                  <Copy v-else class="h-3.5 w-3.5" />
                </button>
              </div>
              <button
                type="button"
                class="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-600 transition-colors hover:text-neutral-900"
                @click="addToCalendar"
              >
                <CalendarPlus class="h-3.5 w-3.5" />
                <span>{{ t("addToCalendar") }}</span>
              </button>
            </div>
            <span
              class="inline-flex shrink-0 items-center rounded-full px-2.5 py-1 text-xs font-medium capitalize"
              :class="getStatusBadge(foundBooking.booking_status).class"
            >
              {{ getStatusBadge(foundBooking.booking_status).text }}
            </span>
          </div>

          <div class="flex items-center gap-3 border-t border-gray-100 pt-4">
            <img
              v-if="foundBooking.theme?.images?.[0]"
              :src="foundBooking.theme.images[0]"
              alt=""
              class="h-14 w-14 shrink-0 rounded-xl object-cover"
            />
            <div
              v-else
              class="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-[#FAF8F4] text-gray-400"
            >
              <Calendar class="h-5 w-5" />
            </div>
            <div class="min-w-0 flex-1">
              <p
                v-if="foundBooking.package_name"
                class="truncate text-base font-semibold text-neutral-900"
              >
                {{ foundBooking.package_name }}
              </p>
              <p
                class="truncate"
                :class="
                  foundBooking.package_name
                    ? 'text-sm text-gray-500'
                    : 'text-base font-semibold text-neutral-900'
                "
              >
                {{ foundBooking.theme?.name }}
              </p>
              <p class="truncate text-sm text-gray-500">
                {{ studioStore.studio?.name }}
              </p>
            </div>
          </div>

          <div
            v-if="foundBooking.package_sessions?.length"
            class="space-y-2"
          >
            <p class="text-xs font-medium uppercase tracking-wide text-gray-500">
              {{ t("packages") }}
            </p>
            <div
              v-for="(session, index) in foundBooking.package_sessions"
              :key="session.id"
              class="rounded-xl bg-[#FAF8F4] px-3 py-2.5"
            >
              <p class="text-xs text-gray-500">
                {{
                  t("packageSetOf")
                    .replace("{n}", String(session.package_sequence || index + 1))
                    .replace(
                      "{m}",
                      String(foundBooking.package_sessions.length),
                    )
                }}
              </p>
              <p class="text-sm font-semibold text-neutral-900">
                {{ session.theme_name }}
              </p>
              <p class="text-xs text-gray-500">
                {{ session.booking_date }} · {{ session.start_time }} -
                {{ session.end_time }}
              </p>
            </div>
          </div>

          <dl
            v-else
            class="grid grid-cols-2 gap-3 rounded-xl bg-[#FAF8F4] p-3"
          >
            <div class="flex items-start gap-2.5">
              <Calendar class="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
              <div class="min-w-0">
                <dt class="text-[11px] text-gray-500">{{ t("date") }}</dt>
                <dd class="text-sm font-medium text-neutral-900">
                  {{ formattedDate }}
                </dd>
              </div>
            </div>
            <div class="flex items-start gap-2.5">
              <Clock class="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
              <div class="min-w-0">
                <dt class="text-[11px] text-gray-500">{{ t("time") }}</dt>
                <dd class="text-sm font-medium text-neutral-900">
                  {{ formattedTime }}
                </dd>
              </div>
            </div>
            <div
              v-if="foundBooking.pax_count"
              class="col-span-2 flex items-start gap-2.5 border-t border-[#E5E0D5]/60 pt-2.5"
            >
              <Users class="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
              <div class="min-w-0">
                <dt class="text-[11px] text-gray-500">
                  {{ t("numberOfGuests") }}
                </dt>
                <dd class="text-sm font-medium text-neutral-900">
                  {{ foundBooking.pax_count }} {{ t("people") }}
                </dd>
              </div>
            </div>
          </dl>
        </section>

        <!-- Photo Delivery Card -->
        <section
          v-if="deliveryLinks.length > 0"
          class="space-y-3 rounded-2xl border border-[#E5E0D5] bg-white p-4"
        >
          <div class="flex items-start gap-3">
            <div
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FAF8F4] text-neutral-900"
            >
              <Images class="h-5 w-5" />
            </div>
            <div class="min-w-0 flex-1 space-y-0.5">
              <h3 class="text-sm font-semibold text-neutral-900">
                {{ t("photoDelivery") }}
              </h3>
              <p class="text-xs text-gray-500">
                {{ t("photoDeliveryDesc") }}
              </p>
            </div>
          </div>

          <a
            v-if="deliveryLinks.length === 1 && !deliveryLinks[0]?.label"
            :href="deliveryLinks[0].url"
            target="_blank"
            rel="noopener noreferrer"
            class="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-neutral-900 px-4 text-sm font-medium text-white transition-colors hover:bg-neutral-800"
          >
            <span>{{ t("viewPhotos") }}</span>
            <ExternalLink class="h-4 w-4" />
          </a>

          <div v-else class="space-y-2">
            <div
              v-for="item in deliveryLinks"
              :key="item.key"
              class="flex flex-col gap-2 rounded-xl bg-[#FAF8F4] p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <p
                v-if="item.label"
                class="min-w-0 flex-1 truncate text-xs font-medium text-neutral-800"
              >
                {{ item.label }}
              </p>
              <a
                :href="item.url"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-neutral-900 px-4 text-sm font-medium text-white transition-colors hover:bg-neutral-800"
              >
                <span>{{ t("viewPhotos") }}</span>
                <ExternalLink class="h-4 w-4" />
              </a>
            </div>
          </div>
        </section>

        <!-- Card 2: Customer Details & Payment Summary -->
        <section class="space-y-4 rounded-2xl border border-[#E5E0D5] bg-white p-4">
          <div class="space-y-3">
            <h3 class="text-sm font-semibold text-neutral-900">
              {{ t("customerDetails") || "Customer Details" }}
            </h3>
            <dl class="space-y-2 text-sm">
              <div class="flex justify-between gap-3">
                <dt class="text-gray-500">{{ t("name") || "Name" }}</dt>
                <dd class="text-right font-medium text-neutral-900">
                  {{ foundBooking.customer_name }}
                </dd>
              </div>
              <div class="flex justify-between gap-3">
                <dt class="text-gray-500">{{ t("phone") || "Phone" }}</dt>
                <dd class="tabular-nums text-right font-medium text-neutral-900">
                  {{ foundBooking.customer_phone }}
                </dd>
              </div>
              <div
                v-if="foundBooking.customer_email"
                class="flex justify-between gap-3"
              >
                <dt class="text-gray-500">{{ t("email") || "Email" }}</dt>
                <dd class="break-all text-right font-medium text-neutral-900">
                  {{ foundBooking.customer_email }}
                </dd>
              </div>
              <div
                v-if="formattedCreatedDate"
                class="flex justify-between gap-3"
              >
                <dt class="text-gray-500">{{ t("bookedOn") }}</dt>
                <dd class="tabular-nums text-right font-medium text-neutral-900">
                  {{ formattedCreatedDate }}
                </dd>
              </div>
            </dl>
          </div>

          <div
            v-if="foundBooking.total_amount !== undefined"
            class="space-y-3 border-t border-dashed border-[#E5E0D5] pt-4"
          >
            <h3 class="flex items-center gap-2 text-sm font-semibold text-neutral-900">
              <Receipt class="h-4 w-4 text-gray-400" />
              {{ t("paymentSummary") }}
            </h3>

            <dl class="space-y-2 text-sm">
              <div class="flex justify-between gap-3">
                <dt class="text-gray-500">
                  {{ foundBooking.theme?.name }} ({{
                    foundBooking.theme?.base_pax || 1
                  }}
                  {{ t("people") }})
                </dt>
                <dd class="tabular-nums font-medium text-neutral-900">
                  {{ formatAmount(foundBooking.base_price) }}
                </dd>
              </div>

              <div
                v-if="
                  foundBooking.extra_pax_fee && foundBooking.extra_pax_fee > 0
                "
                class="flex justify-between gap-3"
              >
                <dt class="text-gray-500">
                  {{
                    t("extraPaxCount").replace(
                      "{n}",
                      String(
                        foundBooking.pax_count -
                          (foundBooking.theme?.base_pax || 1),
                      ),
                    )
                  }}
                </dt>
                <dd class="tabular-nums font-medium text-neutral-900">
                  {{ formatAmount(foundBooking.extra_pax_fee) }}
                </dd>
              </div>

              <div
                v-if="
                  foundBooking.special_pricing_applied &&
                  foundBooking.special_pricing_applied !== 0
                "
                class="flex justify-between gap-3"
              >
                <dt class="text-gray-500">
                  {{
                    foundBooking.special_pricing_label || t("specialPrice")
                  }}
                </dt>
                <dd class="tabular-nums font-medium text-neutral-900">
                  {{ foundBooking.special_pricing_applied > 0 ? "+" : ""
                  }}{{ formatAmount(foundBooking.special_pricing_applied) }}
                </dd>
              </div>

              <div
                v-for="addon in foundBooking.addons"
                :key="addon.addon?.name || addon.name"
                class="flex justify-between gap-3"
              >
                <dt class="text-gray-500">
                  {{ addon.addon?.name || addon.name }} × {{ addon.quantity }}
                </dt>
                <dd class="tabular-nums font-medium text-neutral-900">
                  {{ formatAmount(addon.price_at_booking || addon.price) }}
                </dd>
              </div>

              <div
                v-if="
                  foundBooking.discount_amount &&
                  foundBooking.discount_amount > 0
                "
                class="flex justify-between gap-3 border-t border-gray-100 pt-2"
              >
                <dt class="text-[#15803D]">
                  {{ t("discount") }}
                  <span v-if="foundBooking.coupon_code"
                    >({{ foundBooking.coupon_code }})</span
                  >
                </dt>
                <dd class="tabular-nums font-medium text-[#15803D]">
                  -{{ formatAmount(foundBooking.discount_amount) }}
                </dd>
              </div>
            </dl>

            <div class="flex items-center justify-between border-t border-gray-100 pt-3">
              <span class="text-sm text-gray-500">{{ t("status") }}</span>
              <span
                :class="[
                  'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium capitalize',
                  getPaymentStatusBadge(foundBooking.payment_status).class,
                ]"
              >
                {{ getPaymentStatusBadge(foundBooking.payment_status).text }}
              </span>
            </div>

            <div class="flex items-baseline justify-between">
              <span class="text-base font-medium text-neutral-900">{{
                t("total")
              }}</span>
              <span class="tabular-nums text-lg font-semibold text-neutral-900">{{
                formatAmount(foundBooking.total_amount)
              }}</span>
            </div>

            <div
              v-if="
                foundBooking.deposit_amount &&
                foundBooking.deposit_amount < foundBooking.total_amount
              "
              class="flex justify-between text-sm text-[#15803D]"
            >
              <span>{{ t("depositPaid") }}</span>
              <span class="tabular-nums font-medium">{{
                formatAmount(foundBooking.deposit_amount)
              }}</span>
            </div>

            <div
              v-if="
                foundBooking.balance_amount && foundBooking.balance_amount > 0
              "
              class="flex items-center justify-between gap-3 text-sm"
            >
              <span class="flex flex-wrap items-center gap-2 text-gray-600">
                <span>{{ t("balanceDueAtStudio") }}</span>
                <span
                  class="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
                >
                  {{ t("payAtStudio") }}
                </span>
              </span>
              <span class="tabular-nums font-semibold text-[#1A1A1A]">{{
                formatAmount(foundBooking.balance_amount)
              }}</span>
            </div>
          </div>
        </section>

        <section
          v-if="bookingQrUrl"
          class="space-y-3 rounded-2xl border border-[#E5E0D5] bg-white p-4 text-center"
        >
          <h4
            class="flex items-center justify-center gap-1.5 text-sm font-medium text-gray-900"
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

        <div class="flex flex-col gap-2.5 pt-2">
          <a
            v-if="getWhatsAppUrl"
            :href="getWhatsAppUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-neutral-900 px-4 text-sm font-medium text-white transition-colors hover:bg-neutral-800"
          >
            <MessageCircle class="h-4 w-4" />
            {{ t("contactStudio") }}
          </a>
          <button
            type="button"
            class="flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-[#DCD6C8] bg-white px-4 text-sm font-medium text-neutral-900 transition-colors hover:bg-[#FAF8F4]"
            @click="reset"
          >
            <RefreshCw class="h-4 w-4" />
            {{ t("checkAnother") }}
          </button>
        </div>
      </div>
    </main>

    <PoweredBySesifoto class="py-8" />
  </div>
</template>

<style scoped>
.animate-fade-in {
  animation: fade-in 0.3s ease-out;
}
@keyframes fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
</style>
