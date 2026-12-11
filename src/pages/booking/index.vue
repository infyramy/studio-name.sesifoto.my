<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from "vue";
import { useRouter, useRoute } from "vue-router";
import { useStudioStore } from "@/stores/studio";
import { useTranslation } from "@/composables/useTranslation";
import { useCurrency } from "@/composables/useCurrency";
import { useDateFormat } from "@/composables/useDateFormat";
import { useSanitize } from "@/composables/useSanitize";
import { api } from "@/services/api";
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Calendar,
  Clock,
  Plus,
  Minus,
  Check,
  Info,
  Loader2,
  ArrowRight,
  ArrowLeft,
  X,
  AlertCircle,
  ShoppingBag,
  Trash2,
  Ticket,
  Image as ImageIcon,
  Pencil,
  Mail,
  Phone,
  Layers,
} from "lucide-vue-next";
import type {
  Theme,
  Coupon,
  BatchBookingRequest,
  BookingPackage,
} from "@/types";
import Modal from "@/components/Modal.vue";
import ImageCarousel from "@/components/ImageCarousel.vue";
import PoweredBySesifoto from "@/components/PoweredBySesifoto.vue";
import { marked } from "marked";
import {
  useBookingSession,
  useBookingHolds,
  useBookingStatePersistence,
  usePackageBookingWizard,
  submitPublicBookingCheckout,
  applyCheckoutResult,
  isPaymentUnavailableError,
  isSlotUnavailableError,
  type CartHold,
  type BookingCartItem,
  type PackageSessionDraft,
} from "@/composables/booking";
import {
  deriveAccessiblePortalAccent,
  readablePortalAccentText,
} from "@/utils/portal-color";
import { showHoldCreationError } from "@/lib/hold-api-error";
import {
  discardCachedTurnstileToken,
  prefetchTurnstileToken,
} from "@/lib/turnstile";

const { sanitize } = useSanitize();

const router = useRouter();
const route = useRoute();
const studioStore = useStudioStore();
const { t } = useTranslation();
const { formatPriceWhole } = useCurrency();

const bookingAccentStyle = computed(() => {
  const accent = deriveAccessiblePortalAccent(
    studioStore.brandColor,
    ["#f3f2ee", "#fafaf8", "#eae8e2"],
    0.12,
  );
  return {
    "--bk-primary": accent,
    "--bk-primary-fg": readablePortalAccentText(accent),
  } as Record<string, string>;
});
const { formatDate } = useDateFormat();

const bookingClosed = computed(
  () => studioStore.websiteSettings?.bookingOpen === false,
);

// ============================================
// Session / holds / persistence (extracted)
// ============================================
const {
  getSessionId,
  getReferralCode,
  initializeSession,
  clearSession,
} = useBookingSession();

const {
  clearBookingState: clearPersistedBookingState,
  scheduleSave,
  disposePersistence,
} = useBookingStatePersistence(400);

const {
  holdExpiresAt,
  holdCountdown,
  unifiedCartHoldExpiresAt,
  unifiedCartHoldCountdown,
  createCartHold,
  createBatchCartHold,
  releaseCartHold,
  getActiveHolds,
  startHoldCountdown: startHoldCountdownBase,
  stopHoldCountdown,
  startUnifiedCartHoldTimer: startUnifiedCartHoldTimerBase,
  stopUnifiedCartHoldTimer: stopUnifiedCartHoldTimerBase,
  disposeHoldTimers,
} = useBookingHolds({
  getSessionId,
  getStudioId: () => studioStore.studio?.id || "",
});

// Cart Mode Detection
const isCartModeEnabled = computed(() => {
  return studioStore.studio?.settings?.cart_mode_enabled === true;
});

const {
  activePackage,
  bookingGroupId,
  currentSequenceIndex,
  completedSessions,
  orderedThemeIds,
  orderConfirmed,
  selectedChain,
  packageSpecialPricingApplied,
  packageSpecialPricingLabel,
  isPackageMode,
  isContinuousPackage,
  canReorderThemes,
  packageThemes,
  currentPackageTheme,
  isLastPackageTheme,
  startPackage,
  clearPackage,
  hydratePackage,
  moveOrderedTheme,
  setOrderedThemeIds,
  confirmThemeOrder,
  setSelectedChain,
  setPackageSpecialPricing,
  resolveTheme,
  stashCurrentSession,
  advanceSequence,
  allSessionsIncludingCurrent,
  packagePayableTotal,
} = usePackageBookingWizard();

/** Chain starts loaded for continuous package date */
const continuousChainStarts = ref<
  Array<{
    startTime: string;
    chain: Array<{
      themeId: string;
      sequence: number;
      startTime: string;
      endTime: string;
    }>;
  }>
>([]);
/** Server auto-picked a different theme order for this date */
const packageAutoReorderNotice = ref(false);

/** When set, finishing/cancelling a package theme edit returns here (e.g. summary step 6). */
const packageEditReturnStep = ref<number | null>(null);

/** Step 3: copy current pax/addons onto remaining package themes */
const applySameDetailsToRemainingSets = ref(false);
/** Separated packages: remember details to prefill later themes' step 3 */
const packageDetailsTemplate = ref<{
  pax: number;
  addons: Record<string, number>;
} | null>(null);

const allowSingleThemeBooking = computed(
  () => studioStore.websiteSettings?.allowSingleThemeBooking !== false,
);

const showThemeCatalog = computed(() => allowSingleThemeBooking.value);

// Multiple Slot Mode Detection (disabled during package wizard)
const isMultipleSlotEnabled = computed(() => {
  if (isPackageMode.value) return false;
  return studioStore.websiteSettings?.allowMultipleSlot === true;
});

// Cart State Management (only used when cart mode enabled)
type CartItem = BookingCartItem;
const cart = ref<CartItem[]>([]);
const expandedCartItems = ref<Set<string>>(new Set());

const toggleCartItemExpansion = (itemId: string) => {
  if (expandedCartItems.value.has(itemId)) {
    expandedCartItems.value.delete(itemId);
  } else {
    expandedCartItems.value.add(itemId);
  }
};

// Steps
const currentStep = ref<number>(1);

// Terms acceptance tracking
const termsAccepted = ref(false);

// Terms content from database
const termsContent = ref<string>("");
const loadingTerms = ref(true);

// Computed property to parse markdown to HTML
const termsContentHtml = computed(() => {
  if (!termsContent.value) return "";
  return marked(termsContent.value) as string;
});

let holdCleanupIntervalId: ReturnType<typeof setInterval> | null = null;

onMounted(async () => {
  // Initialize session
  initializeSession();

  // Wait for studio to be loaded before attempting recovery
  // This ensures isCartModeEnabled computed property works correctly
  let waitCount = 0;
  while (!studioStore.studio && waitCount < 20) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    waitCount++;
  }
  loadingThemes.value = false;

  // Clean up any invalid saved state (no meaningful progress) immediately
  try {
    const savedState = localStorage.getItem("booking_state");
    if (savedState) {
      const state = JSON.parse(savedState);
      const hasMeaningfulProgress =
        state.selectedTheme ||
        state.packageState?.packageId ||
        state.currentStep > 1 ||
        (state.cartItems && state.cartItems.length > 0);

      if (!hasMeaningfulProgress) {
        localStorage.removeItem("booking_state");
      }
    }
  } catch (error) {
    console.error("Failed to clean up saved state:", error);
  }

  // Check for saved state after studio is loaded
  await attemptStateRecovery();

  // Deep-link: /booking?theme=<id> (only if recovery did not restore a theme)
  const themeQuery = route.query.theme;
  if (typeof themeQuery === "string" && themeQuery && !selectedTheme.value) {
    const match = studioStore.themes.find((th) => th.id === themeQuery);
    if (match) {
      selectedTheme.value = match;
      selectedDurationOptionId.value = defaultDurationOptionIdForTheme(match);
      currentStep.value = 2;
    }
  }

  // Clean expired holds
  cleanExpiredHolds();

  // Fetch terms and conditions from database
  try {
    const terms = await api.getTerms();
    const preferEn =
      studioStore.currentLanguage === "EN" ||
      studioStore.websiteSettings?.defaultLanguage === "EN";
    if (preferEn && terms.contentEn) {
      termsContent.value = terms.contentEn;
    } else if (terms.contentBm) {
      termsContent.value = terms.contentBm;
    } else if (terms.contentEn) {
      termsContent.value = terms.contentEn;
    }
  } catch (error) {
    console.error("Failed to fetch terms:", error);
  } finally {
    loadingTerms.value = false;
  }

  // Start background cleanup interval
  holdCleanupIntervalId = setInterval(() => {
    cleanExpiredHolds();
  }, 60000); // Every minute
});

onUnmounted(() => {
  disposeHoldTimers();
  disposePersistence();
  if (holdCleanupIntervalId) clearInterval(holdCleanupIntervalId);
});

// ============================================
// Page Refresh Recovery
// ============================================
async function attemptStateRecovery() {
  const savedState = localStorage.getItem("booking_state");
  if (!savedState) return;

  try {
    const state = JSON.parse(savedState);
    const savedAt = new Date(state.savedAt);
    const minutesAgo = (new Date().getTime() - savedAt.getTime()) / (1000 * 60);

    // Only recover if saved within 30 minutes
    if (minutesAgo > 30) {
      localStorage.removeItem("booking_state");
      return;
    }

    // Don't show recovery if still at step 1 without theme/package selection
    // (user just browsing, nothing meaningful to recover)
    if (
      state.currentStep === 1 &&
      !state.selectedTheme &&
      !state.packageState?.packageId
    ) {
      return; // Don't show dialog, but keep state in case they select theme
    }

    // Verify we're on the same studio
    // (Studio slug should already be correct due to early detection in slug.ts)
    if (state.studioSlug && studioStore.studio?.slug !== state.studioSlug) {
      // Different studio - clear state
      localStorage.removeItem("booking_state");
      return;
    }

    recoveryState.value = state;
    showRecoveryDialog.value = true;
  } catch (error) {
    console.error("Recovery failed:", error);
    localStorage.removeItem("booking_state");
  }
}

function clearBookingState() {
  clearPersistedBookingState();
  try {
    localStorage.removeItem("booking_session_id");
  } catch (error) {
    console.error("Failed to clear booking state:", error);
  }
}

async function dismissRecoveryDialog() {
  const sessionId = recoveryState.value?.sessionId;
  showRecoveryDialog.value = false;

  if (sessionId) {
    try {
      await api.releaseSessionHolds(sessionId);
    } catch (error) {
      console.error("Failed to release session holds:", error);
    }
  }

  recoveryState.value = null;
  clearBookingState();
}

async function restorePackageFromState(state: any): Promise<boolean> {
  const pkgState = state.packageState;
  if (!pkgState?.packageId) {
    clearPackage();
    return false;
  }

  const pkg = studioStore.packages.find((p) => p.id === pkgState.packageId);
  if (!pkg) {
    clearPackage();
    return false;
  }

  hydratePackage({
    pkg,
    bookingGroupId: pkgState.bookingGroupId || crypto.randomUUID(),
    currentSequenceIndex: pkgState.currentSequenceIndex ?? 0,
    completedSessions: pkgState.completedSessions || [],
    orderedThemeIds: pkgState.orderedThemeIds || [],
    orderConfirmed: pkgState.orderConfirmed ?? true,
    selectedChain: pkgState.selectedChain || null,
  });

  const currentMeta = packageThemes.value[currentSequenceIndex.value];
  const themeFromPackage = currentMeta
    ? resolveTheme(studioStore.themes, currentMeta.themeId)
    : null;
  if (themeFromPackage) {
    selectedTheme.value = themeFromPackage;
    await studioStore.loadAddonsForTheme(themeFromPackage.id);
  } else if (state.selectedTheme) {
    selectedTheme.value = state.selectedTheme;
  }

  return true;
}

function packageChainHoldIds(state: any): string[] {
  const chain = state.packageState?.selectedChain?.chain || [];
  return chain
    .map((seg: any) => seg.hold?.holdId)
    .filter((id: string | undefined): id is string => !!id);
}

async function restoreBookingState(state: any) {
  isRecovering.value = true;

  try {
    const restoredPackage = await restorePackageFromState(state);

    // Restore basic selections (theme may already be set from package hydrate)
    if (!restoredPackage && state.selectedTheme) {
      selectedTheme.value = state.selectedTheme;
    }
    if (state.selectedDurationOptionId) {
      selectedDurationOptionId.value = state.selectedDurationOptionId;
    } else if (selectedTheme.value) {
      selectedDurationOptionId.value =
        defaultDurationOptionIdForTheme(selectedTheme.value);
    }
    if (selectedTheme.value) {
      fetchAvailableDates();
    }
    if (state.selectedDate) selectedDate.value = state.selectedDate;
    if (state.paxCount) paxCount.value = state.paxCount;
    if (state.selectedAddons) selectedAddons.value = state.selectedAddons;
    if (state.addonsApplyTo === "all" || state.addonsApplyTo === "firstOnly")
      addonsApplyTo.value = state.addonsApplyTo;
    if (state.customerInfo) customerInfo.value = state.customerInfo;
    if (state.termsAccepted) termsAccepted.value = state.termsAccepted;

    // Scroll to the selected date after a short delay (to allow dates to load)
    if (state.selectedDate) {
      setTimeout(() => {
        scrollToSelectedDate();
      }, 500);
    }

    // Continuous package chain holds
    const chainHoldIds = restoredPackage ? packageChainHoldIds(state) : [];
    if (restoredPackage && chainHoldIds.length > 0) {
      const activeHolds = await getActiveHolds();
      const allChainHoldsValid = chainHoldIds.every((id) =>
        activeHolds.some((h) => h.holdId === id),
      );

      if (allChainHoldsValid) {
        if (state.confirmedSlot) confirmedSlot.value = state.confirmedSlot;
        if (state.selectedSlot) selectedSlot.value = state.selectedSlot;
        if (state.selectedSlots) selectedSlots.value = state.selectedSlots;

        const latestHold = [...(state.packageState?.selectedChain?.chain || [])]
          .map((seg: any) => seg.hold)
          .filter(Boolean)
          .sort(
            (a: any, b: any) =>
              new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime(),
          )
          .pop();
        if (latestHold?.expiresAt) {
          holdExpiresAt.value = new Date(latestHold.expiresAt);
          if (!isCartModeEnabled.value) startHoldCountdown();
        }

        currentStep.value = state.currentStep || 3;
        showRecoveryDialog.value = false;
        return;
      }

      // Chain holds expired: keep package + date, return to time pick
      setSelectedChain(null);
      confirmedSlot.value = null;
      selectedSlot.value = state.selectedSlot || null;
      currentStep.value = 2;
      if (state.selectedDate) {
        await selectDate(state.selectedDate);
      }
      showModal({
        title: t("reservationExpired"),
        message: t("reservationExpiredMessage"),
        type: "warning",
        confirmText: t("ok"),
      });
      showRecoveryDialog.value = false;
      return;
    }

    // Determine holds for restoration
    const hasMultipleHolds =
      state.mode === "single" && state.confirmedSlots?.length > 0;
    // Skip single-hold path when continuous package chain holds already handled above
    const hasSingleHold =
      state.mode === "single" &&
      state.confirmedSlot?.hold?.holdId &&
      chainHoldIds.length === 0;

    // Validate and restore holds
    if (hasMultipleHolds) {
      const activeHolds = await getActiveHolds();
      const allHoldsStillValid = state.confirmedSlots.every((s: any) =>
        activeHolds.some((h) => h.holdId === s.hold?.holdId),
      );

      if (allHoldsStillValid) {
        // All holds still valid
        confirmedSlots.value = state.confirmedSlots;
        confirmedSlot.value = state.confirmedSlots[0];
        selectedSlots.value = state.selectedSlots || [];
        selectedSlot.value = state.selectedSlot;

        const latestHold =
          state.confirmedSlots[state.confirmedSlots.length - 1].hold;
        if (latestHold?.expiresAt) {
          holdExpiresAt.value = new Date(latestHold.expiresAt);
          startHoldCountdown();
        }
        currentStep.value = state.currentStep || 3;

        // Load time slots if needed
        if (selectedTheme.value && studioStore.studio && selectedDate.value) {
          loadingSlots.value = true;
          try {
            const slots = await loadTimeSlotsForDate(selectedDate.value);
            timeSlots.value = processTimeSlots(slots, selectedDate.value);
          } catch (err) {
            console.error("Failed to load time slots:", err);
          } finally {
            loadingSlots.value = false;
          }
        }
      } else {
        // Some/all holds expired
        selectedSlots.value = state.selectedSlots || [];
        selectedSlot.value = state.selectedSlot;
        currentStep.value = 2; // Back to time selection
        showModal({
          title: t("reservationExpired"),
          message: t("reservationExpiredMessage"),
          type: "warning",
          confirmText: t("ok"),
        });
      }
    } else if (hasSingleHold) {
      const holds = await getActiveHolds();
      const hold = holds.find(
        (h) => h.holdId === state.confirmedSlot.hold.holdId,
      );

      if (hold) {
        // Hold still valid
        confirmedSlot.value = state.confirmedSlot;
        selectedSlot.value = state.selectedSlot;
        holdExpiresAt.value = new Date(hold.expiresAt);
        startHoldCountdown();
        currentStep.value = state.currentStep || 3;

        // Load time slots if needed
        if (selectedTheme.value && studioStore.studio && selectedDate.value) {
          loadingSlots.value = true;
          try {
            const slots = await loadTimeSlotsForDate(selectedDate.value);
            timeSlots.value = processTimeSlots(slots, selectedDate.value);
          } catch (err) {
            console.error("Failed to load time slots:", err);
          } finally {
            loadingSlots.value = false;
          }
        }
      } else {
        // Hold expired
        selectedSlot.value = state.selectedSlot;
        currentStep.value = 2; // Back to time selection
        showModal({
          title: t("reservationExpired"),
          message: t("reservationExpiredMessage"),
          type: "warning",
          confirmText: t("ok"),
        });
      }
    } else if (state.mode === "single" && state.currentStep === 2) {
      // Restore step 2 (time slot selection)
      currentStep.value = 2;

      // Restore selected slots if exists
      if (state.selectedSlots) {
        selectedSlots.value = state.selectedSlots;
      }
      if (state.selectedSlot) {
        selectedSlot.value = state.selectedSlot;
      }

      // Load time slots if date and theme are selected
      if (selectedTheme.value && studioStore.studio && selectedDate.value) {
        loadingSlots.value = true;
        try {
          const slots = await loadTimeSlotsForDate(selectedDate.value);
          timeSlots.value = processTimeSlots(slots, selectedDate.value);
        } catch (err) {
          console.error("Failed to load time slots:", err);
        } finally {
          loadingSlots.value = false;
        }
      }
    } else if (state.mode === "cart" && state.currentStep === 2) {
      // Restore cart mode step 2 (time slot selection for adding to cart)
      currentStep.value = 2;

      // Restore selected slots if exists
      if (state.selectedSlots) {
        selectedSlots.value = state.selectedSlots;
      }
      if (state.selectedSlot) {
        selectedSlot.value = state.selectedSlot;
      }

      // Load time slots if date and theme are selected
      if (selectedTheme.value && studioStore.studio && selectedDate.value) {
        loadingSlots.value = true;
        try {
          const slots = await loadTimeSlotsForDate(selectedDate.value);
          timeSlots.value = processTimeSlots(slots, selectedDate.value);
        } catch (err) {
          console.error("Failed to load time slots:", err);
        } finally {
          loadingSlots.value = false;
        }
      }
    } else if (state.mode === "cart" && state.currentStep === 3) {
      // Restore cart mode step 3 (Pax & Addons - before adding to cart)
      currentStep.value = 3;

      // Restore selected slots (needed for Add to Cart button to work)
      if (state.selectedSlots) {
        selectedSlots.value = state.selectedSlots;
      }
      if (state.selectedSlot) {
        selectedSlot.value = state.selectedSlot;
      }

      // Load time slots in background for when user goes back
      if (selectedTheme.value && studioStore.studio && selectedDate.value) {
        loadingSlots.value = true;
        try {
          const slots = await loadTimeSlotsForDate(selectedDate.value);
          timeSlots.value = processTimeSlots(slots, selectedDate.value);
        } catch (err) {
          console.error("Failed to load time slots:", err);
        } finally {
          loadingSlots.value = false;
        }
      }
    } else if (state.mode === "cart" && state.cartItems?.length > 0) {
      // Restore cart items with valid holds
      await restoreCartItems(state.cartItems);
      currentStep.value = state.currentStep || 4;
    } else {
      // No holds, just restore step
      currentStep.value = state.currentStep || 1;
      if (state.selectedSlot) selectedSlot.value = state.selectedSlot;
      if (state.selectedSlots) selectedSlots.value = state.selectedSlots;
      if (state.confirmedSlot) confirmedSlot.value = state.confirmedSlot;
    }

    // Continuous package: reload chain timing grid when back on date/time
    if (
      restoredPackage &&
      isContinuousPackage.value &&
      activePackage.value &&
      orderConfirmed.value &&
      selectedDate.value &&
      currentStep.value === 2
    ) {
      loadingSlots.value = true;
      try {
        const chainResult = await api.getPackageChainSlots(
          activePackage.value.id,
          selectedDate.value,
          packageThemes.value.map((t) => t.themeId),
          getSessionId(),
        );
        continuousChainStarts.value = chainResult.starts.filter(
          (row) => row.available !== false,
        );
        timeSlots.value = processTimeSlots(
          mapPackageChainStartsToSlots(chainResult.starts),
          selectedDate.value,
        );
      } catch (err) {
        console.error("Failed to load package chain slots on restore:", err);
      } finally {
        loadingSlots.value = false;
      }
    }

    showRecoveryDialog.value = false;
  } finally {
    isRecovering.value = false;
  }
}

async function restoreCartItems(savedCartItems: any[]) {
  const restoredItems: any[] = [];
  const expiredItems: any[] = [];
  let latestExpiresAt: Date | null = null;

  for (const item of savedCartItems) {
    if (!item.hold?.holdId) continue;

    const holds = await getActiveHolds();
    const hold = holds.find((h) => h.holdId === item.hold.holdId);

    if (hold) {
      // Hold still active
      const restoredItem = {
        ...item,
        hold: hold,
      };
      restoredItems.push(restoredItem);

      // Track the latest expiry time (all holds should have same expiry with unified system)
      const holdExpiry = new Date(hold.expiresAt);
      if (!latestExpiresAt || holdExpiry > latestExpiresAt) {
        latestExpiresAt = holdExpiry;
      }
    } else {
      expiredItems.push(item);
    }
  }

  cart.value = restoredItems;

  // Start unified cart hold timer if there are restored items
  if (restoredItems.length > 0 && latestExpiresAt) {
    startUnifiedCartHoldTimer(latestExpiresAt);
  }

  // Show summary
  if (restoredItems.length > 0) {
    const message =
      expiredItems.length > 0
        ? `${restoredItems.length} ${t("restoredItems")}. ${
            expiredItems.length
          } ${t("itemsExpired")}.`
        : `${restoredItems.length} ${t("restoredItems")}!`;
    showModal({
      title: t("success"),
      message: message,
      type: "success",
      confirmText: t("ok"),
    });
  } else if (expiredItems.length > 0) {
    showModal({
      title: t("reservationExpired"),
      message: t("allItemsExpired"),
      type: "warning",
      confirmText: t("ok"),
    });
  }
}

// Reset terms when navigating away from the terms step (scroll happens in @before-enter)
watch(currentStep, (newStep) => {
  if (isCartModeEnabled.value) {
    // In cart mode, terms are in step 6
    // Don't reset if moving to summary (step 7)
    if (newStep !== 6 && newStep !== 7) {
      termsAccepted.value = false;
    }
  } else {
    // In single mode, terms are in step 5
    // Don't reset if moving to summary (step 6)
    if (newStep !== 5 && newStep !== 6) {
      termsAccepted.value = false;
    }
  }
});

// Dynamic steps array based on cart mode
const steps = computed(() => {
  if (isCartModeEnabled.value) {
    // Cart mode: 7 steps
    return [
      { id: 1, title: t("stepSelectTheme") },
      { id: 2, title: t("stepDateAndTime") },
      { id: 3, title: t("stepPaxAndAddons") },
      { id: 4, title: t("cartReview") || "Cart Review" },
      { id: 5, title: t("stepCustomerInformation") },
      { id: 6, title: t("termsAndConditions") || "Terms & Conditions" },
      { id: 7, title: t("stepSummary") },
    ];
  } else {
    // Single mode: 6 steps
    return [
      { id: 1, title: t("stepSelectTheme") },
      { id: 2, title: t("stepDateAndTime") },
      { id: 3, title: t("stepPaxAndAddons") },
      { id: 4, title: t("stepCustomerInformation") },
      { id: 5, title: t("termsAndConditions") || "Terms & Conditions" },
      { id: 6, title: t("stepSummary") },
    ];
  }
});

// Data Selections
const selectedTheme = ref<Theme | null>(null);
const selectedDurationOptionId = ref<string | null>(null);

function defaultDurationOptionIdForTheme(theme: Theme): string | null {
  const opts = theme.duration_options;
  if (!opts?.length) return null;
  return opts.find((o) => o.is_default)?.id ?? opts[0]?.id ?? null;
}

function resolveAvailabilityDurationOptionId(theme?: Theme | null): string | undefined {
  if (isPackageMode.value) return undefined;
  const t = theme ?? selectedTheme.value;
  const opts = t?.duration_options;
  if (!opts?.length) return undefined;
  if (opts.length === 1) return opts[0].id;
  const picked =
    selectedDurationOptionId.value &&
    opts.some((o) => o.id === selectedDurationOptionId.value)
      ? selectedDurationOptionId.value
      : defaultDurationOptionIdForTheme(t!);
  return picked ?? undefined;
}

const activeDurationOptions = computed(() => {
  const opts = selectedTheme.value?.duration_options;
  if (!opts?.length) return [];
  return [...opts].sort((a, b) => a.sort_order - b.sort_order);
});

const showDurationOptionPicker = computed(
  () => !isPackageMode.value && activeDurationOptions.value.length > 1,
);

const selectedDurationOption = computed(() => {
  const opts = selectedTheme.value?.duration_options;
  if (!opts?.length) return null;
  if (
    selectedDurationOptionId.value &&
    opts.some((o) => o.id === selectedDurationOptionId.value)
  ) {
    return opts.find((o) => o.id === selectedDurationOptionId.value) ?? null;
  }
  return opts.find((o) => o.is_default) ?? opts[0] ?? null;
});

const themeDisplayBasePrice = computed(
  () =>
    selectedDurationOption.value?.base_price ??
    selectedTheme.value?.base_price ??
    0,
);

const themeDisplayDurationMinutes = computed(
  () =>
    selectedDurationOption.value?.duration_minutes ??
    selectedTheme.value?.duration_minutes ??
    0,
);

const themeEffectiveBasePax = computed(() => {
  const theme = selectedTheme.value;
  if (!theme) return 1;
  if (theme.pax_by_duration && selectedDurationOption.value?.base_pax != null) {
    return selectedDurationOption.value.base_pax;
  }
  return theme.base_pax || 1;
});

function durationOptionDisplayLabel(
  opt: Pick<ThemeDurationOption, "name" | "duration_minutes">,
): string {
  const trimmed = opt.name?.trim();
  if (trimmed) return trimmed;
  return `${opt.duration_minutes} ${t("minutes")}`;
}

function cartItemDurationOption(item: BookingCartItem): ThemeDurationOption | null {
  const opts = item.theme.duration_options;
  if (!opts?.length) return null;
  if (item.durationOptionId) {
    return opts.find((o) => o.id === item.durationOptionId) ?? null;
  }
  return opts.find((o) => o.is_default) ?? opts[0] ?? null;
}

function cartItemBasePax(item: BookingCartItem): number {
  const opt = cartItemDurationOption(item);
  if (item.theme.pax_by_duration && opt?.base_pax != null) {
    return opt.base_pax;
  }
  return item.theme.base_pax || 1;
}

function cartItemBasePrice(item: BookingCartItem): number {
  return cartItemDurationOption(item)?.base_price ?? item.theme.base_price;
}

function cartItemDurationLabel(item: BookingCartItem): string {
  const opt = cartItemDurationOption(item);
  if (opt) return durationOptionDisplayLabel(opt);
  return `${item.theme.duration_minutes} ${t("minutes")}`;
}

function clearDateAndSlotSelection() {
  selectedDate.value = null;
  selectedSlot.value = null;
  selectedSlots.value = [];
  confirmedSlot.value = null;
  confirmedSlots.value = [];
  setSelectedChain(null);
  continuousChainStarts.value = [];
  timeSlots.value = [];
}

async function selectDurationOption(optionId: string) {
  if (selectedDurationOptionId.value === optionId) return;
  selectedDurationOptionId.value = optionId;
  if (selectedTheme.value?.pax_by_duration) {
    paxCount.value = themeEffectiveBasePax.value;
  }
  clearDateAndSlotSelection();
  await fetchAvailableDates();
}

async function loadTimeSlotsForDate(dateStr: string) {
  if (!selectedTheme.value || !studioStore.studio) return [];
  return api.getAvailableTimeSlots(
    studioStore.studio.id,
    selectedTheme.value.id,
    dateStr,
    getSessionId(),
    resolveAvailabilityDurationOptionId(),
  );
}
const selectedDate = ref<string | null>(null);
const selectedSlot = ref<any | null>(null);
const selectedSlots = ref<any[]>([]); // Multi-slot mode: array of selected slots
const paxCount = ref(1);
const selectedAddons = ref<Record<string, number>>({});

/** When multiple slots: apply addons to all slots or first slot only. Only used when allowMultipleSlot is true. */
const addonsApplyTo = ref<"all" | "firstOnly">("all");
const expandedAddonDesc = ref<Record<string, boolean>>({});
const customerInfo = ref({
  name: "",
  phone: "",
  email: "",
  notes: "",
});

// ============================================
// Hold Management State
// ============================================
const confirmedSlot = ref<any | null>(null); // Slot with active hold
const confirmedSlots = ref<any[]>([]); // Multi-slot mode: array of confirmed slots with holds
const isCreatingHold = ref(false); // Loading state for hold creation

// Page refresh recovery
const isRecovering = ref(false);
const showRecoveryDialog = ref(false);
const recoveryState = ref<any | null>(null);

// ============================================
// Modal State Management
// ============================================
const modalState = ref({
  show: false,
  title: "",
  message: "",
  type: "info" as "info" | "success" | "error" | "warning",
  confirmText: "",
  cancelText: "",
  showCancel: false,
  onConfirm: () => {},
  onCancel: () => {},
});

// Image Gallery State
const galleryState = ref({
  show: false,
  images: [] as string[],
  initialIndex: 0,
  title: "" as string,
  description: "" as string,
  metaItems: [] as { label: string; value: string }[],
  includesLabel: "" as string,
  includesItems: [] as { name: string; detail?: string }[],
});

const openGallery = (theme: Theme) => {
  if (theme.images && theme.images.length > 0) {
    const metaItems = [
      {
        label: t("price"),
        value: `RM${formatPriceWhole(theme.base_price)}`,
      },
      {
        label: t("duration"),
        value: `${theme.duration_minutes} ${t("minutes")}`,
      },
      {
        label: t("basePax"),
        value: `${theme.base_pax} ${t("pax")}`,
      },
    ];
    if (theme.extra_pax_price > 0) {
      metaItems.push({
        label: t("extraPaxFee").replace(":", ""),
        value: `+RM${formatPriceWhole(theme.extra_pax_price)}`,
      });
    }

    const sortedOpts = [...(theme.duration_options ?? [])].sort(
      (a, b) => a.sort_order - b.sort_order,
    );
    const hasMultiDuration = sortedOpts.length > 1;

    galleryState.value = {
      show: true,
      images: theme.images,
      initialIndex: 0,
      title: theme.name,
      description: theme.description_long || theme.description_short,
      metaItems,
      includesLabel: hasMultiDuration ? t("duration") : "",
      includesItems: hasMultiDuration
        ? sortedOpts.map((opt) => ({
            name: durationOptionDisplayLabel(opt),
            detail: [
              opt.name?.trim()
                ? `${opt.duration_minutes} ${t("minutes")}`
                : "",
              theme.pax_by_duration && opt.base_pax != null
                ? `${opt.base_pax} ${t("pax")}`
                : "",
              `RM${formatPriceWhole(opt.base_price)}`,
            ]
              .filter(Boolean)
              .join(" · "),
          }))
        : [],
    };
  }
};

function packageCover(pkg: BookingPackage) {
  return (
    pkg.images?.[0] ||
    pkg.themes.find((theme) => theme.images?.[0])?.images?.[0] ||
    ""
  );
}

/** Package card media: own cover, else up to 2 theme covers for split thumb. */
function packageMediaCovers(pkg: BookingPackage): string[] {
  if (pkg.images?.[0]) return [pkg.images[0]];
  const covers = [...pkg.themes]
    .sort((a, b) => a.sequence - b.sequence)
    .map((theme) => theme.images?.[0])
    .filter((url): url is string => !!url);
  return [...new Set(covers)].slice(0, 2);
}

function packageHasGallery(pkg: BookingPackage) {
  const images =
    pkg.images?.length > 0
      ? pkg.images
      : pkg.themes.flatMap((theme) => theme.images || []).filter(Boolean);
  return images.length > 0;
}

function packageIncludesLabel(pkg: BookingPackage) {
  return [...pkg.themes]
    .sort((a, b) => a.sequence - b.sequence)
    .map((theme) => theme.name)
    .join(" → ");
}

/**
 * Continuous wall-clock minutes: sum(durations) + buffers between sets.
 * Matches API buildContinuousChainOrNull (buffer of theme i applies before i).
 */
function continuousPackageWallMinutes(
  themes: Array<{ durationMinutes?: number; bufferMinutes?: number }>,
): number {
  if (!themes.length) return 0;
  let total = themes[0]?.durationMinutes || 0;
  for (let i = 1; i < themes.length; i++) {
    const theme = themes[i]!;
    total += (theme.bufferMinutes ?? 15) + (theme.durationMinutes || 0);
  }
  return total;
}

function packageTotalDuration(pkg: BookingPackage) {
  const themes = [...pkg.themes].sort((a, b) => a.sequence - b.sequence);
  if (pkg.timingMode === "continuous") {
    return continuousPackageWallMinutes(themes);
  }
  return themes.reduce((sum, theme) => sum + (theme.durationMinutes || 0), 0);
}

const studioLogoUrl = computed(
  () => studioStore.studio?.logo_url?.trim() || "",
);

const openPackageGallery = (pkg: BookingPackage) => {
  const images =
    pkg.images?.length > 0
      ? pkg.images
      : pkg.themes.flatMap((theme) => theme.images || []).filter(Boolean);
  if (!images.length) return;

  const themes = [...pkg.themes].sort((a, b) => a.sequence - b.sequence);
  const totalDuration =
    pkg.timingMode === "continuous"
      ? continuousPackageWallMinutes(themes)
      : themes.reduce((sum, theme) => sum + (theme.durationMinutes || 0), 0);

  galleryState.value = {
    show: true,
    images: [...new Set(images)],
    initialIndex: 0,
    title: pkg.name,
    description: pkg.descriptionShort || "",
    metaItems: [
      {
        label: t("price"),
        value: `RM${formatPriceWhole(pkg.basePrice)}`,
      },
      {
        label: t("packages"),
        value: `${themes.length} ${t("themesInPackage")}`,
      },
      ...(totalDuration > 0
        ? [
            {
              label: t("duration"),
              value: `${totalDuration} ${t("minutes")}`,
            },
          ]
        : []),
      ...(pkg.depositAmount != null && pkg.depositAmount > 0
        ? [
            {
              label: t("deposit"),
              value: `RM${formatPriceWhole(pkg.depositAmount)}`,
            },
          ]
        : []),
    ],
    includesLabel: t("packageIncludes"),
    includesItems: themes.map((theme) => ({
      name: theme.name,
      detail: [
        theme.durationMinutes
          ? `${theme.durationMinutes} ${t("minutes")}`
          : "",
        theme.basePax ? `${t("basePax")} ${theme.basePax} ${t("pax")}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  };
};

const closeGallery = () => {
  galleryState.value.show = false;
};

const openAddonImage = (addon: any) => {
  if (!addon?.image) return;
  galleryState.value = {
    show: true,
    images: [addon.image],
    initialIndex: 0,
    title: addon.name || "",
    description: addon.description || "",
    metaItems: addon.price
      ? [
          {
            label: t("price"),
            value: `RM${formatPriceWhole(addon.price)}`,
          },
        ]
      : [],
    includesLabel: "",
    includesItems: [],
  };
};

// Transition Direction
const transitionName = ref("slide-left");

function onStepBeforeEnter() {
  window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
}

watch(currentStep, (newStep, oldStep) => {
  if (newStep > oldStep) {
    transitionName.value = "slide-left";
  } else {
    transitionName.value = "slide-right";
  }
});

function showModal(config: {
  title: string;
  message: string;
  type?: "info" | "success" | "error" | "warning";
  confirmText?: string;
  cancelText?: string;
  showCancel?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    modalState.value = {
      show: true,
      title: config.title,
      message: config.message,
      type: config.type || "info",
      confirmText: config.confirmText || t("ok"),
      cancelText: config.cancelText || t("cancel"),
      showCancel: config.showCancel || false,
      onConfirm: () => {
        modalState.value.show = false;
        resolve(true);
      },
      onCancel: () => {
        modalState.value.show = false;
        resolve(false);
      },
    };
  });
}

function closeModal() {
  modalState.value.show = false;
}

// Form validation errors
const formErrors = ref({
  name: "",
  phone: "",
  email: "",
});
const formTouched = ref({
  name: false,
  phone: false,
  email: false,
});
const formAttempted = ref(false);

function showFieldError(field: "name" | "phone" | "email") {
  return !!(
    formErrors.value[field] &&
    (formTouched.value[field] || formAttempted.value)
  );
}

// Validation functions
const validateName = () => {
  if (!customerInfo.value.name || customerInfo.value.name.trim() === "") {
    formErrors.value.name = t("fieldRequired");
    return false;
  }
  formErrors.value.name = "";
  return true;
};

const onNameBlur = () => {
  formTouched.value.name = true;
  validateName();
};

const onPhoneBlur = () => {
  formTouched.value.phone = true;
  validatePhone();
};

const onEmailBlur = () => {
  formTouched.value.email = true;
  validateEmail();
};

// Country codes for phone input
const countryCodes = [
  { code: "+60", label: "MY", flag: "🇲🇾" },
  { code: "+65", label: "SG", flag: "🇸🇬" },
];
const selectedCountryCode = ref("+60");
const localPhone = ref("");

function onLocalPhoneInput() {
  const cleaned = localPhone.value.replace(/[\s-]/g, "");
  if (cleaned.startsWith("0")) {
    localPhone.value = cleaned.replace(/^0+/, "");
  }
  formErrors.value.phone = "";
}

// Sync localPhone/countryCode TO customerInfo.phone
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

  customerInfo.value.phone = `${selectedCountryCode.value}${cleanLocal}`;
  formErrors.value.phone = "";
});

// Custom Dropdown State
const isCountryDropdownOpen = ref(false);
const countryDropdownRef = ref<HTMLElement | null>(null);

function toggleCountryDropdown(event: Event) {
  event.stopPropagation(); // Prevent immediate closing due to document listener
  isCountryDropdownOpen.value = !isCountryDropdownOpen.value;
}

function selectCountry(code: string) {
  selectedCountryCode.value = code;
  isCountryDropdownOpen.value = false;
}

// Close dropdown when clicking outside
onMounted(() => {
  document.addEventListener("click", () => {
    isCountryDropdownOpen.value = false;
  });
});

// Sync customerInfo.phone FROM existing value (e.g. if pre-filled)
watch(
  () => customerInfo.value.phone,
  (newVal) => {
    if (!newVal) return;
    // Avoid infinite loop if values match constructed phone
    let cleanLocal = localPhone.value.trim();
    if (cleanLocal.startsWith("0")) cleanLocal = cleanLocal.substring(1);
    if (newVal === `${selectedCountryCode.value}${cleanLocal}`) return;

    if (newVal.startsWith("+60")) {
      selectedCountryCode.value = "+60";
      localPhone.value = newVal.slice(3).replace(/^0+/, "");
    } else if (newVal.startsWith("+65")) {
      selectedCountryCode.value = "+65";
      localPhone.value = newVal.slice(3).replace(/^0+/, "");
    } else {
      // Default to input value if no matching prefix (fallback) or assume local MY
      localPhone.value = newVal.replace(/^0+/, "");
    }
  },
  { immediate: true },
);

const validatePhone = () => {
  if (!localPhone.value || localPhone.value.trim() === "") {
    formErrors.value.phone = t("fieldRequired");
    return false;
  }

  const cleanLocal = localPhone.value.replace(/[\s-]/g, "");
  // Remove leading 0 for validation logic if user typed it
  const effectiveLocal = cleanLocal.startsWith("0")
    ? cleanLocal.substring(1)
    : cleanLocal;

  if (selectedCountryCode.value === "+60") {
    // Malaysian format: 9-10 digits (excluding +60), starts with 1
    // e.g. 12-3456789 (9 digits) or 11-23456789 (10 digits)
    const myRegex = /^1[0-46-9]-*[0-9]{7,8}$/;
    if (!myRegex.test(effectiveLocal)) {
      formErrors.value.phone = t("invalidPhone");
      return false;
    }
  } else if (selectedCountryCode.value === "+65") {
    // Singapore format: 8 digits, starts with 8 or 9
    const sgRegex = /^[89][0-9]{7}$/;
    if (!sgRegex.test(effectiveLocal)) {
      formErrors.value.phone = t("invalidPhone"); // Reuse or add specific SG message
      return false;
    }
  }

  formErrors.value.phone = "";
  return true;
};

const validateEmail = () => {
  if (!customerInfo.value.email || customerInfo.value.email.trim() === "") {
    formErrors.value.email = t("fieldRequired");
    return false;
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(customerInfo.value.email)) {
    formErrors.value.email = t("invalidEmail");
    return false;
  }
  formErrors.value.email = "";
  return true;
};

const validateCustomerForm = () => {
  formAttempted.value = true;
  const nameValid = validateName();
  const phoneValid = validatePhone();
  const emailValid = validateEmail();
  return nameValid && phoneValid && emailValid;
};

const isProcessingPayment = ref(false);
const loadingThemes = ref(true);
const loadingDates = ref(true);
const dateScroller = ref<HTMLElement | null>(null);

// Coupon State
const couponCode = ref("");
const validatedCoupon = ref<Coupon | null>(null);
const isValidatingCoupon = ref(false);
const couponError = ref("");
const selectedCouponItemIndex = ref<number | null>(null); // For cart mode: which item to apply to

// Available dates fetched from backend API
const dates = ref<
  {
    date: string;
    day: number;
    month: string;
    weekday: string;
    isBlackout: boolean;
    blackoutReason?: string;
    isSpecial: boolean;
    slotsAvailable?: number;
    slotsTotal?: number;
    specialLabel?: string;
  }[]
>([]);

const dateRangeStart = ref<string>("");
const dateRangeEnd = ref<string>("");

// Pricing rules fetched from backend
const pricingRules = ref<
  {
    name: string;
    date_range_start: string;
    date_range_end: string;
    rule_type: "percentage_increase" | "fixed_price";
    value: number;
  }[]
>([]);

// Fetch available dates from backend
async function fetchAvailableDates() {
  if (!selectedTheme.value || !studioStore.studio) {
    dates.value = [];
    return;
  }

  // Helper function to format date as YYYY-MM-DD in LOCAL timezone (not UTC)
  const formatDateLocal = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  loadingDates.value = true;
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const studio = studioStore.studio;

    const websiteSettings = studioStore.websiteSettings;

    // Debug: log the booking window settings
    console.log("[fetchAvailableDates] websiteSettings:", {
      bookingWindowStart: websiteSettings?.bookingWindowStart,
      bookingWindowEnd: websiteSettings?.bookingWindowEnd,
      today: formatDateLocal(today),
    });

    // Determine start date: prioritize theme custom availability, then global booking window
    let startDate = new Date(today);

    // Check if theme has custom availability with start date
    if (
      selectedTheme.value?.use_custom_availability &&
      selectedTheme.value?.available_start_date
    ) {
      const themeStart = new Date(
        selectedTheme.value.available_start_date + "T00:00:00",
      );
      startDate = themeStart > today ? themeStart : today;
    } else if (websiteSettings?.bookingWindowStart) {
      // Fall back to global booking window start
      const windowStart = new Date(
        websiteSettings.bookingWindowStart + "T00:00:00",
      );
      startDate = windowStart > today ? windowStart : today;
    }

    // Determine end date: prioritize theme custom availability, then global booking window
    let endDate = new Date(startDate);

    // Check if theme has custom availability with end date
    if (
      selectedTheme.value?.use_custom_availability &&
      selectedTheme.value?.available_end_date
    ) {
      const themeEnd = new Date(
        selectedTheme.value.available_end_date + "T00:00:00",
      );
      endDate = themeEnd;
    } else if (websiteSettings?.bookingWindowEnd) {
      // Fall back to global booking window end
      const windowEnd = new Date(
        websiteSettings.bookingWindowEnd + "T00:00:00",
      );
      endDate = windowEnd;
    } else {
      // Default: 30 days from start
      endDate.setDate(startDate.getDate() + 29); // 30 days total
    }

    // Validation: If booking window end is before today, booking has passed
    if (websiteSettings?.bookingWindowEnd) {
      const windowEnd = new Date(
        websiteSettings.bookingWindowEnd + "T00:00:00",
      );
      if (windowEnd < today) {
        console.log(
          "[fetchAvailableDates] Booking window has passed, no dates available",
        );
        dates.value = [];
        loadingDates.value = false;
        return;
      }
    }

    // Validation: Ensure endDate is not before startDate
    if (endDate < startDate) {
      console.warn(
        "[fetchAvailableDates] endDate < startDate, adjusting endDate to startDate + 29 days",
      );
      endDate = new Date(startDate);
      endDate.setDate(startDate.getDate() + 29);
    }

    // Format dates for API call using LOCAL timezone
    const startDateStr = formatDateLocal(startDate);
    const endDateStr = formatDateLocal(endDate);

    console.log("[fetchAvailableDates] Date range:", {
      startDate: startDateStr,
      endDate: endDateStr,
      themeCustomAvailability: selectedTheme.value?.use_custom_availability,
      themeStartDate: selectedTheme.value?.available_start_date,
      themeEndDate: selectedTheme.value?.available_end_date,
      globalStartDate: websiteSettings?.bookingWindowStart,
      globalEndDate: websiteSettings?.bookingWindowEnd,
    });

    // Store range for reference
    dateRangeStart.value = startDateStr;
    dateRangeEnd.value = endDateStr;

    // Fetch from backend
    const dateInfos = await api.getAvailableDates(
      studio.id,
      selectedTheme.value.id,
      startDateStr,
      endDateStr,
      resolveAvailabilityDurationOptionId(),
    );

    // Transform backend response to frontend format
    dates.value = dateInfos.map((info) => {
      const d = new Date(info.date + "T00:00:00"); // Parse as local date
      return {
        date: info.date,
        day: d.getDate(),
        month: d.toLocaleString("default", { month: "short" }),
        weekday: d.toLocaleString("default", { weekday: "short" }),
        isBlackout: info.status === "blackout",
        blackoutReason:
          info.status === "blackout" ? "Tidak tersedia" : undefined,
        isSpecial: info.status === "special_pricing",
        slotsAvailable: info.slots_available,
        slotsTotal: info.slots_total,
        specialLabel: info.special_pricing_label,
      };
    });
  } catch (error) {
    console.error("Failed to fetch available dates:", error);
    dates.value = [];
  } finally {
    loadingDates.value = false;
  }
}

// Watch for theme changes to reload dates, pricing rules, and addons
watch(selectedTheme, async () => {
  if (selectedTheme.value) {
    fetchAvailableDates();
    // Load theme-specific addons (if the theme has custom addons configured)
    await studioStore.loadAddonsForTheme(selectedTheme.value.id);
    // Fetch pricing rules for showing surcharge/discount info
    if (studioStore.studio) {
      try {
        const rules = await api.getPricingRules(studioStore.studio.id);
        pricingRules.value = rules.map((r) => ({
          name: r.name,
          date_range_start: r.date_range_start,
          date_range_end: r.date_range_end,
          rule_type: r.rule_type,
          value: r.value,
        }));
      } catch (e) {
        console.error("Failed to fetch pricing rules:", e);
        pricingRules.value = [];
      }
    }
  } else {
    dates.value = [];
    pricingRules.value = [];
  }
});

// Time slots - will be loaded from API when date is selected
const timeSlots = ref<any[]>([]);
const loadingSlots = ref(false);

// Helpers
const selectTheme = (theme: Theme) => {
  clearPackage();
  applySameDetailsToRemainingSets.value = false;
  packageDetailsTemplate.value = null;
  showSessionOrderDrawer.value = false;
  selectedTheme.value = theme;
  selectedDurationOptionId.value = defaultDurationOptionIdForTheme(theme);
  paxCount.value = themeEffectiveBasePax.value; // Reset/Set to base pax
  selectedDate.value = null; // Reset date
  selectedSlot.value = null; // Reset slot
  selectedSlots.value = []; // Reset multi-slot selection
  // Don't auto-navigate - user must click next button
};

const showSessionOrderDrawer = ref(false);

function openSessionOrderDrawer() {
  if (!activePackage.value) return;
  showSessionOrderDrawer.value = true;
}

function closeSessionOrderDrawer() {
  showSessionOrderDrawer.value = false;
}

function confirmSessionOrderDrawer() {
  if (canReorderThemes.value) {
    confirmThemeOrder();
    syncPackageThemeFromOrder();
  }
  closeSessionOrderDrawer();
}

const selectPackage = (pkg: BookingPackage) => {
  startPackage(pkg);
  applySameDetailsToRemainingSets.value = false;
  packageDetailsTemplate.value = null;
  continuousChainStarts.value = [];
  packageAutoReorderNotice.value = false;
  setSelectedChain(null);

  const firstId =
    orderedThemeIds.value[0] ||
    [...pkg.themes].sort((a, b) => a.sequence - b.sequence)[0]?.themeId;
  const theme = firstId
    ? resolveTheme(studioStore.themes, firstId)
    : undefined;
  if (!theme) return;

  selectedTheme.value = theme;
  paxCount.value = pkg.basePax || theme.base_pax || 1;
  selectedDate.value = null;
  selectedSlot.value = null;
  selectedSlots.value = [];
  selectedAddons.value = {};

  // Session order as drawer when Back-to-back + auto-adjust is on
  if (pkg.timingMode === "continuous" && pkg.allowThemeReorder) {
    showSessionOrderDrawer.value = true;
  } else {
    showSessionOrderDrawer.value = false;
  }
};

function syncPackageThemeFromOrder() {
  const meta = packageThemes.value[0];
  if (!meta) return;
  const theme = resolveTheme(studioStore.themes, meta.themeId);
  if (!theme) return;
  selectedTheme.value = theme;
  paxCount.value = activePackage.value?.basePax || theme.base_pax || 1;
}

function onMovePackageTheme(index: number, delta: number) {
  moveOrderedTheme(index, delta);
  syncPackageThemeFromOrder();
  continuousChainStarts.value = [];
  setSelectedChain(null);
  selectedDate.value = null;
  selectedSlot.value = null;
  timeSlots.value = [];
}

function buildCurrentPackageDraft(): PackageSessionDraft | null {
  if (!isPackageMode.value || !selectedTheme.value || !selectedDate.value) {
    return null;
  }
  const slot =
    confirmedSlot.value ||
    selectedSlot.value ||
    (confirmedSlots.value[0] ?? null);
  if (!slot) return null;

  const sequence =
    currentPackageTheme.value?.sequence ?? currentSequenceIndex.value + 1;

  return {
    theme: selectedTheme.value,
    sequence,
    date: selectedDate.value,
    slot,
    pax: paxCount.value,
    addons: { ...selectedAddons.value },
    hold: slot.hold,
    extrasTotal: extraPaxCost.value + addonsTotal.value,
  };
}

function maxPaxForTheme(theme: Theme): number {
  if (theme.strict_max_people) return theme.base_pax || 1;
  return theme.max_total_people || theme.base_pax || 1;
}

function clampPackagePax(theme: Theme, pax: number): number {
  return Math.min(Math.max(1, pax), maxPaxForTheme(theme));
}

function filterAddonsForLoadedTheme(
  source: Record<string, number>,
): Record<string, number> {
  const available = new Set(studioStore.addons.map((a) => a.id));
  const filtered: Record<string, number> = {};
  for (const [id, qty] of Object.entries(source)) {
    if (qty > 0 && available.has(id)) {
      const addon = studioStore.addons.find((a) => a.id === id);
      if (!addon) continue;
      const maxQty =
        addon.addon_type === "single"
          ? 1
          : addon.max_quantity && addon.max_quantity > 0
            ? addon.max_quantity
            : qty;
      filtered[id] = Math.min(qty, maxQty);
    }
  }
  return filtered;
}

function extrasTotalForTheme(
  theme: Theme,
  pax: number,
  addons: Record<string, number>,
): number {
  const extra = Math.max(0, pax - (theme.base_pax || 0));
  let addonsCost = 0;
  for (const [id, qty] of Object.entries(addons)) {
    const addon = studioStore.addons.find((a) => a.id === id);
    if (addon && qty > 0) addonsCost += addon.price * qty;
  }
  return extra * (theme.extra_pax_price || 0) + addonsCost;
}

function packageBasePax(): number {
  return activePackage.value?.basePax || selectedTheme.value?.base_pax || 1;
}

function packageExtraPaxPrice(): number {
  return activePackage.value?.extraPaxPrice || 0;
}

function extrasTotalForPackage(
  pax: number,
  addons: Record<string, number>,
): number {
  const extra = Math.max(0, pax - packageBasePax());
  let addonsCost = 0;
  for (const [id, qty] of Object.entries(addons)) {
    const addon = studioStore.addons.find((a) => a.id === id);
    if (addon && qty > 0) addonsCost += addon.price * qty;
  }
  return extra * packageExtraPaxPrice() + addonsCost;
}

/** Package-level pax/addons: charge extras on seq 1 only; mirror pax on all sets. */
async function applyPackageLevelDetailsToAllSessions(source: {
  pax: number;
  addons: Record<string, number>;
}) {
  const primaryMeta = packageThemes.value[0];
  if (!primaryMeta) return;

  const pricingTheme =
    resolveTheme(studioStore.themes, primaryMeta.themeId) ||
    selectedTheme.value;
  if (!pricingTheme) return;

  await studioStore.loadAddonsForTheme(pricingTheme.id);
  const packageMax = activePackage.value?.strictMaxPeople
    ? packageBasePax()
    : activePackage.value?.maxTotalPeople ||
      Math.min(
        ...packageThemes.value.map((meta) => {
          const theme = resolveTheme(studioStore.themes, meta.themeId);
          return theme ? maxPaxForTheme(theme) : source.pax;
        }),
      );
  const pax = Math.min(Math.max(1, source.pax), packageMax || source.pax);
  const addons = filterAddonsForLoadedTheme(source.addons);
  const extras = extrasTotalForPackage(pax, addons);

  for (const meta of packageThemes.value) {
    const theme =
      resolveTheme(studioStore.themes, meta.themeId) || pricingTheme;
    const existing = completedSessions.value.find(
      (s) => s.sequence === meta.sequence,
    );
    if (!existing) continue;

    const isPrimary = meta.sequence === 1;
    stashCurrentSession({
      ...existing,
      theme,
      pax,
      addons: isPrimary ? { ...addons } : {},
      extrasTotal: isPrimary ? extras : 0,
    });
  }
}

function stashPackageScheduleDraft() {
  if (!selectedTheme.value || !selectedDate.value) return null;
  const slot =
    confirmedSlot.value ||
    selectedSlot.value ||
    (confirmedSlots.value[0] ?? null);
  if (!slot) return null;
  const sequence =
    currentPackageTheme.value?.sequence ?? currentSequenceIndex.value + 1;
  const existing = completedSessions.value.find(
    (s) => s.sequence === sequence,
  );
  const draft: PackageSessionDraft = {
    theme: selectedTheme.value,
    sequence,
    date: selectedDate.value,
    slot,
    pax: existing?.pax ?? packageBasePax(),
    addons: existing?.addons ? { ...existing.addons } : {},
    hold: slot.hold,
    extrasTotal: existing?.extrasTotal ?? 0,
  };
  stashCurrentSession(draft);
  return draft;
}

async function enterPackageDetailsStep() {
  const primaryMeta = packageThemes.value[0];
  if (!primaryMeta) return;
  const theme = resolveTheme(studioStore.themes, primaryMeta.themeId);
  if (!theme) return;

  currentSequenceIndex.value = 0;
  selectedTheme.value = theme;
  await studioStore.loadAddonsForTheme(theme.id);

  const existing = completedSessions.value.find((s) => s.sequence === 1);
  if (existing) {
    selectedDate.value = existing.date;
    selectedSlot.value = existing.slot;
    confirmedSlot.value = existing.slot;
    if (existing.hold?.expiresAt) {
      holdExpiresAt.value = new Date(existing.hold.expiresAt);
      startHoldCountdown();
    }
  }
  paxCount.value =
    existing?.pax || activePackage.value?.basePax || theme.base_pax || 1;
  selectedAddons.value = existing?.addons ? { ...existing.addons } : {};
  currentStep.value = 3;
}

function canEditPackageSet(sequence: number): boolean {
  if (!isPackageMode.value) return false;
  return completedSessions.value.some((s) => s.sequence === sequence);
}

async function loadPackageThemeOntoForm(sequence: number) {
  const session = completedSessions.value.find((s) => s.sequence === sequence);
  if (!session) return false;

  const themeIndex = packageThemes.value.findIndex(
    (t) => t.sequence === sequence,
  );
  if (themeIndex < 0) return false;

  currentSequenceIndex.value = themeIndex;
  selectedTheme.value = session.theme;
  paxCount.value = session.pax;
  selectedAddons.value = { ...session.addons };
  selectedSlots.value = [];
  confirmedSlots.value = [];
  applySameDetailsToRemainingSets.value = false;
  await studioStore.loadAddonsForTheme(session.theme.id);

  if (isContinuousPackage.value && selectedChain.value) {
    const seg = selectedChain.value.chain.find((s) => s.sequence === sequence);
    const slot = {
      id: session.slot?.id || `chain-${session.theme.id}-${seg?.startTime}`,
      start: seg?.startTime || session.slot?.start,
      end: seg?.endTime || session.slot?.end,
      available: true,
      price: 0,
      hold: session.hold,
    };
    selectedDate.value = session.date;
    selectedSlot.value = slot;
    confirmedSlot.value = slot;
    if (session.hold?.expiresAt) {
      holdExpiresAt.value = new Date(session.hold.expiresAt);
      startHoldCountdown();
    }
    currentStep.value = 3;
    return true;
  }

  await selectDate(session.date);

  const match =
    timeSlots.value.find(
      (slot) =>
        slot.id === session.slot?.id ||
        (slot.start === session.slot?.start && slot.end === session.slot?.end),
    ) || session.slot;

  selectedSlot.value = match;
  confirmedSlot.value = match;
  if (session.hold?.expiresAt || match?.hold?.expiresAt) {
    const expires = session.hold?.expiresAt || match?.hold?.expiresAt;
    holdExpiresAt.value = new Date(expires);
    if (match && session.hold) {
      confirmedSlot.value = { ...match, hold: session.hold };
    }
    startHoldCountdown();
  }

  currentStep.value = 2;
  return true;
}

async function finishPackageAfterAllThemeDetails() {
  applySameDetailsToRemainingSets.value = false;
  packageDetailsTemplate.value = null;
  const sessions = allSessionsIncludingCurrent(null);

  if (isCartModeEnabled.value) {
    const confirmed = await showAddToCartConfirmationDialog();
    if (!confirmed) return;
    pushPackageSessionsToCart(sessions);
    clearPackage();
    selectedTheme.value = null;
    selectedDate.value = null;
    selectedSlot.value = null;
    selectedSlots.value = [];
    selectedAddons.value = {};
    confirmedSlot.value = null;
    confirmedSlots.value = [];
    currentStep.value = 4;
    return;
  }

  currentStep.value = 4;
}

async function beginNextPackageTheme() {
  const nextMeta = packageThemes.value[currentSequenceIndex.value];
  if (!nextMeta) return false;
  const theme = resolveTheme(studioStore.themes, nextMeta.themeId);
  if (!theme) return false;

  selectedTheme.value = theme;
  selectedSlots.value = [];
  await studioStore.loadAddonsForTheme(theme.id);

  paxCount.value = activePackage.value?.basePax || theme.base_pax || 1;
  selectedAddons.value = {};

  if (isContinuousPackage.value && selectedChain.value) {
    const seg = selectedChain.value.chain.find(
      (s) => s.sequence === nextMeta.sequence,
    );
    const existing = completedSessions.value.find(
      (s) => s.sequence === nextMeta.sequence,
    );
    if (seg) {
      selectedDate.value = existing?.date || selectedDate.value;
      const slot = {
        id: `chain-${seg.themeId}-${seg.startTime}`,
        start: seg.startTime,
        end: seg.endTime,
        available: true,
        price: 0,
        hold: existing?.hold,
      };
      selectedSlot.value = slot;
      confirmedSlot.value = slot;
    }
    currentStep.value = 3;
    return true;
  }

  selectedDate.value = null;
  selectedSlot.value = null;
  confirmedSlot.value = null;
  confirmedSlots.value = [];
  timeSlots.value = [];
  holdExpiresAt.value = null;
  stopHoldCountdown();
  currentStep.value = 2;
  return true;
}

async function editPackageDetailsFromSummary() {
  if (!isPackageMode.value || !activePackage.value) return;
  packageEditReturnStep.value = currentStep.value;
  await enterPackageDetailsStep();
}

async function editPackageSession(sequence: number) {
  if (!isPackageMode.value || !activePackage.value) return;
  if (!canEditPackageSet(sequence)) return;

  // Continuous schedule is locked; summary edits go to package-level pax/addons
  if (isContinuousPackage.value) {
    await editPackageDetailsFromSummary();
    return;
  }

  if (sequence === currentPackageTheme.value?.sequence && currentStep.value === 2) {
    return;
  }

  if (currentStep.value === 3) {
    await applyPackageLevelDetailsToAllSessions({
      pax: paxCount.value,
      addons: { ...selectedAddons.value },
    });
  } else {
    packageEditReturnStep.value = currentStep.value;
  }

  await loadPackageThemeOntoForm(sequence);
}

function returnFromPackageSessionEdit() {
  const returnStep = packageEditReturnStep.value;
  packageEditReturnStep.value = null;
  if (returnStep != null) {
    currentStep.value = returnStep;
    return true;
  }
  return false;
}

function pushPackageSessionsToCart(sessions: PackageSessionDraft[]) {
  if (!activePackage.value || !bookingGroupId.value) return;

  const effectiveBase = Math.max(
    0,
    activePackage.value.basePrice + packageSpecialPricingApplied.value,
  );

  for (const session of sessions) {
    const extras = session.extrasTotal;
    const base = session.sequence === 1 ? effectiveBase : 0;
    cart.value.push({
      id: `${bookingGroupId.value}-${session.sequence}-${Date.now()}`,
      theme: session.theme,
      date: session.date,
      slot: session.slot,
      pax: session.pax,
      addons: session.addons,
      total: base + extras,
      hold: session.hold,
      specialPricing:
        session.sequence === 1 && packageSpecialPricingApplied.value !== 0
          ? {
              message: packageSpecialPricingLabel.value || t("specialDate"),
              amount: packageSpecialPricingApplied.value,
            }
          : undefined,
      packageId: activePackage.value.id,
      bookingGroupId: bookingGroupId.value,
      packageSequence: session.sequence,
    });
  }
}

// Helper to convert time string to minutes for comparison
const timeToMinutes = (timeStr: string): number => {
  if (!timeStr) return 0;
  // Handle both 24-hour format (09:00) and display format (9:00 AM)
  let hours: number;
  let minutes: number;

  if (timeStr.includes("AM") || timeStr.includes("PM")) {
    // Display format: "9:00 AM" or "12:30 PM"
    const isPM = timeStr.toUpperCase().includes("PM");
    const timePart = timeStr.replace(/\s*(AM|PM)\s*/i, "");
    const parts = timePart.split(":").map(Number);
    hours = parts[0] || 0;
    minutes = parts[1] || 0;

    if (isPM && hours !== 12) hours += 12;
    if (!isPM && hours === 12) hours = 0;
  } else {
    // 24-hour format: "09:00" or "14:30"
    const parts = timeStr.split(":").map(Number);
    hours = parts[0] || 0;
    minutes = parts[1] || 0;
  }

  return hours * 60 + minutes;
};

// Helper function to process time slots and disable past slots for current date
const processTimeSlots = (slots: any[], dateStr: string) => {
  // Check if selected date is today
  const today = new Date();
  const selectedDateObj = new Date(dateStr + "T00:00:00");
  const isToday =
    selectedDateObj.getFullYear() === today.getFullYear() &&
    selectedDateObj.getMonth() === today.getMonth() &&
    selectedDateObj.getDate() === today.getDate();

  // Get current time in hours and minutes
  const currentHour = today.getHours();
  const currentMinute = today.getMinutes();

  const selectedTimingGroupId = selectedTheme.value?.timing_group_id ?? null;
  const cartItemsForThemeAndDate = cart.value.filter((item) => {
    if (item.date !== dateStr) return false;
    if (item.theme.id === selectedTheme.value?.id) return true;
    if (
      selectedTimingGroupId &&
      item.theme.timing_group_id &&
      item.theme.timing_group_id === selectedTimingGroupId
    ) {
      return true;
    }
    return false;
  });

  return slots.map((slot, index) => {
    // Regular slots use status; continuous chain starts use available: true
    let isAvailable =
      slot.status === "available" || slot.available === true;

    // If it's today, check if the slot time has passed
    if (isToday && isAvailable) {
      // Parse the slot start time (format: "HH:MM" in 24-hour format)
      const slotStart = slot.start || "09:00";
      const [slotHour, slotMinute] = slotStart.split(":").map(Number);

      // Disable if slot time has already passed
      if (
        slotHour < currentHour ||
        (slotHour === currentHour && slotMinute <= currentMinute)
      ) {
        isAvailable = false;
      }
    }

    // Check if this slot overlaps with any cart item (for the same theme and date)
    if (isAvailable && cartItemsForThemeAndDate.length > 0) {
      const slotStartMinutes = timeToMinutes(slot.start || "09:00");
      const slotEndMinutes = timeToMinutes(slot.end || "09:30");

      for (const cartItem of cartItemsForThemeAndDate) {
        // Cart item slot times are in display format (e.g., "9:00 AM")
        const cartSlotStartMinutes = timeToMinutes(cartItem.slot.start);
        const cartSlotEndMinutes = timeToMinutes(cartItem.slot.end);

        // Check for overlap: slot starts before cart item ends AND slot ends after cart item starts
        if (
          slotStartMinutes < cartSlotEndMinutes &&
          slotEndMinutes > cartSlotStartMinutes
        ) {
          isAvailable = false;
          break;
        }
      }
    }

    return {
      id: `slot-${index}`,
      start: formatTimeForDisplay(slot.start || "09:00"),
      end: formatTimeForDisplay(slot.end || "09:30"),
      available: isAvailable,
      price: slot.price,
      isSpecialPricing: slot.is_special_pricing,
      specialPricingLabel: slot.special_pricing_label,
      // Keep continuous chain payload so selectSlot can lock all themes
      chain: slot.chain,
      chainTotalMinutes: slot.chainTotalMinutes,
      // Break/chain hole snap (must survive processTimeSlots)
      entersViaFollowOn: !!slot.entersViaFollowOn,
      unavailableReason: slot.unavailableReason,
      originalSlot: slot,
    };
  });
};

async function refreshTimeSlotsForSelectedDate() {
  if (!selectedTheme.value || !studioStore.studio || !selectedDate.value) {
    return;
  }
  loadingSlots.value = true;
  try {
    const slots = await loadTimeSlotsForDate(selectedDate.value);
    timeSlots.value = processTimeSlots(slots, selectedDate.value);
  } catch (err) {
    console.error("Failed to load time slots:", err);
  } finally {
    loadingSlots.value = false;
  }
}

async function handleHoldCreationFailure(error: unknown) {
  const handled = await showHoldCreationError(error, {
    showModal: async (config) => {
      await showModal(config);
    },
    t,
    onRefreshSlots: refreshTimeSlotsForSelectedDate,
  });
  if (!handled) {
    await showModal({
      title: t("error"),
      message: t("failedToAddToCart"),
      type: "error",
      confirmText: t("ok"),
    });
  }
}

let autoScrollTimeTimer: ReturnType<typeof setTimeout> | null = null;

const selectDate = async (
  dateStr: string,
  options?: { scrollToTime?: boolean },
) => {
  if (autoScrollTimeTimer) {
    clearTimeout(autoScrollTimeTimer);
    autoScrollTimeTimer = null;
  }
  selectedDate.value = dateStr;
  selectedSlot.value = null; // Reset slot
  selectedSlots.value = []; // Reset multi-slot selection
  setSelectedChain(null);
  continuousChainStarts.value = [];
  scrollToSelectedDate();

  if (selectedTheme.value && studioStore.studio) {
    loadingSlots.value = true;
    try {
      if (
        isContinuousPackage.value &&
        activePackage.value &&
        orderConfirmed.value
      ) {
        const chainResult = await api.getPackageChainSlots(
          activePackage.value.id,
          dateStr,
          packageThemes.value.map((t) => t.themeId),
          getSessionId(),
        );
        if (
          chainResult.autoReordered &&
          chainResult.themeIds.length === orderedThemeIds.value.length
        ) {
          setOrderedThemeIds(chainResult.themeIds);
          syncPackageThemeFromOrder();
          packageAutoReorderNotice.value = true;
        } else {
          packageAutoReorderNotice.value = false;
        }
        continuousChainStarts.value = chainResult.starts.filter(
          (row) => row.available !== false,
        );
        timeSlots.value = processTimeSlots(
          mapPackageChainStartsToSlots(chainResult.starts),
          dateStr,
        );
      } else {
        const slots = await loadTimeSlotsForDate(dateStr);
        timeSlots.value = processTimeSlots(slots, dateStr);
      }
    } catch (error) {
      console.error("Failed to load time slots:", error);
      timeSlots.value = [];
      continuousChainStarts.value = [];
    } finally {
      loadingSlots.value = false;
    }
  }

  // Scroll time selection cleanly below the sticky header (without overshooting behind it)
  if (options?.scrollToTime) {
    autoScrollTimeTimer = setTimeout(() => {
      autoScrollTimeTimer = null;
      if (currentStep.value !== 2) return;
      const timeSection = document.querySelector("[data-time-section]");
      if (!timeSection) return;

      const headerHeight =
        document
          .querySelector("header.sticky")
          ?.getBoundingClientRect().height ?? 0;
      const rect = timeSection.getBoundingClientRect();
      const targetTop = Math.max(
        0,
        window.scrollY + rect.top - (headerHeight + 16),
      );

      if (Math.abs(targetTop - window.scrollY) > 8) {
        window.scrollTo({
          top: targetTop,
          behavior: "smooth",
        });
      }
    }, 150);
  }
};

// Helper to format time from "09:00" or "9:00 AM" to "9:00 AM"
const formatTimeForDisplay = (time: string): string => {
  if (!time) return "09:00 AM";
  const trimmed = time.trim();
  const ampmMatch = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (ampmMatch) {
    const hour = parseInt(ampmMatch[1]!, 10);
    const minutes = ampmMatch[2]!;
    const ampm = ampmMatch[3]!.toUpperCase();
    return `${hour}:${minutes} ${ampm}`;
  }
  const parts = trimmed.split(":");
  if (parts.length < 2) return trimmed || "09:00 AM";
  const hours = parts[0] || "09";
  const minutes = (parts[1] || "00").slice(0, 2);
  const hour = parseInt(hours, 10);
  if (isNaN(hour)) return trimmed || "09:00 AM";
  const ampm = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${minutes} ${ampm}`;
};

const formatSlotTimeRange = (
  slot?: { start?: string; end?: string } | null,
): string => {
  if (!slot?.start) return "";
  const start = formatTimeForDisplay(slot.start);
  if (!slot.end) return start;
  return `${start} - ${formatTimeForDisplay(slot.end)}`;
};

function normalizeHm(time: string): string {
  if (!time) return "";
  const [h = "0", m = "00"] = time.split(":");
  return `${String(parseInt(h, 10)).padStart(2, "0")}:${String(m).padStart(2, "0").slice(0, 2)}`;
}

function slotRawStart(slot: any): string {
  const raw =
    slot?.originalSlot?.start ||
    slot?.originalSlot?.startTime ||
    slot?.segmentStart ||
    slot?.start ||
    "";
  return normalizeHm(typeof raw === "string" ? raw : "");
}

/** Map chain-slot API rows to timing chips (shared package total on disabled). */
function mapPackageChainStartsToSlots(
  starts: Array<{
    startTime: string;
    available: boolean;
    unavailableReason?: "occupancy" | "break" | "chain";
    chain: Array<{
      themeId: string;
      sequence: number;
      startTime: string;
      endTime: string;
    }>;
  }>,
) {
  const bookableRows = starts.filter(
    (row) => row.available !== false && row.chain?.length,
  );
  const bookableTotals = bookableRows
    .map((row) => {
      const first = row.chain[0];
      const last = row.chain[row.chain.length - 1];
      if (!first || !last) return 0;
      return Math.max(
        0,
        timeToMinutes(last.endTime) - timeToMinutes(first.startTime),
      );
    })
    .filter((mins) => mins > 0);
  const packageWindowMinutes =
    bookableTotals[0] ||
    continuousPackageWallMinutes(
      [...packageThemes.value].sort((a, b) => a.sequence - b.sequence),
    );

  // FE fallback when API has not remapped yet: break/chain holes snap to
  // nearest earlier bookable start, but never across an occupancy gap.
  // Prefer API remap (available:true + earlier chain already attached).
  const occupancyMins = new Set(
    starts
      .filter((row) => row.unavailableReason === "occupancy")
      .map((row) =>
        timeToMinutes(normalizeHm(row.startTime) || row.startTime),
      ),
  );

  const previousBookable = (startTime: string) => {
    const target = timeToMinutes(normalizeHm(startTime) || startTime);
    let best: (typeof starts)[number] | null = null;
    for (const row of bookableRows) {
      const mins = timeToMinutes(normalizeHm(row.startTime) || row.startTime);
      if (mins >= target) continue;
      // Block snap if any occupancy sits between candidate and this chip
      let blocked = false;
      for (const occ of occupancyMins) {
        if (occ > mins && occ < target) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      if (!best || mins > timeToMinutes(normalizeHm(best.startTime) || best.startTime)) {
        best = row;
      }
    }
    return best;
  };

  return starts.map((row) => {
    const first = row.chain[0];
    const last = row.chain[row.chain.length - 1];
    const forwardBookable = row.available !== false && !!row.chain?.length;
    // API remap already attached an earlier chain while keeping this chip's
    // clock (startTime 12:30, chain starts 12:00). Treat as selectable.
    const chainStartsEarlier =
      forwardBookable &&
      !!first &&
      normalizeHm(first.startTime) !== normalizeHm(row.startTime);
    // Snap only chain-fit holes (pre-break / end-of-day). Break-window chips
    // stay disabled in UI. Occupancy never snaps.
    const maySnapToEarlier =
      !forwardBookable && row.unavailableReason === "chain";
    const snapParent = maySnapToEarlier
      ? previousBookable(row.startTime)
      : null;
    const resolved = forwardBookable ? row : snapParent;
    const resolvedFirst = resolved?.chain?.[0];
    const resolvedLast = resolved?.chain?.[resolved.chain.length - 1];
    const chainWindow =
      resolvedFirst && resolvedLast
        ? Math.max(
            0,
            timeToMinutes(resolvedLast.endTime) -
              timeToMinutes(resolvedFirst.startTime),
          )
        : 0;
    const totalMins =
      forwardBookable || snapParent
        ? chainWindow || packageWindowMinutes
        : packageWindowMinutes;
    const isSnapSelectable = !!snapParent || chainStartsEarlier;
    return {
      id: `chain-start-${row.startTime}`,
      start: row.startTime,
      end: forwardBookable
        ? resolvedLast?.endTime || last?.endTime || row.startTime
        : snapParent
          ? resolvedLast?.endTime || row.startTime
          : first?.endTime || row.startTime,
      // Snap targets are selectable (look available). Occupancy stays false.
      available: forwardBookable || !!snapParent,
      price: 0,
      isSpecialPricing: false,
      chain: resolved,
      chainTotalMinutes: totalMins,
      entersViaFollowOn: isSnapSelectable,
      unavailableReason: row.unavailableReason,
    };
  });
}

/** Continuous: start + every follow-on chain time selected in the timing grid */
function isTimingOptionSelected(slot: any): boolean {
  if (isMultipleSlotEnabled.value) {
    return selectedSlots.value.some((s) => s.id === slot.id);
  }
  if (isContinuousPackage.value && selectedChain.value?.chain?.length) {
    const raw = slotRawStart(slot);
    if (!raw) return selectedSlot.value?.id === slot.id;
    return selectedChain.value.chain.some(
      (seg) => normalizeHm(seg.startTime) === raw,
    );
  }
  return selectedSlot.value?.id === slot.id;
}

/**
 * Continuous timing chips: start options, plus selected-chain follow-on times
 * that are not themselves a start option (highlight without leaving a grid hole).
 */
const continuousTimingOptions = computed(() => {
  if (!isContinuousPackage.value) return timeSlots.value;
  const chain = selectedChain.value?.chain;
  if (!chain?.length) return timeSlots.value;

  const firstKey = normalizeHm(chain[0]?.startTime || "");
  const slots = timeSlots.value.map((s) => {
    const copy = { ...s };
    const raw = slotRawStart(copy);
    const seg = chain.find((c) => normalizeHm(c.startTime) === raw);
    if (seg && raw && raw !== firstKey) {
      copy.end = formatTimeForDisplay(seg.endTime);
      copy.isChainFollowOn = true;
    }
    return copy;
  });
  const present = new Set(slots.map((s) => slotRawStart(s)).filter(Boolean));

  for (const seg of chain) {
    const key = normalizeHm(seg.startTime);
    if (!key || present.has(key)) continue;
    present.add(key);
    slots.push({
      id: `chain-seg-${seg.themeId}-${seg.startTime}`,
      start: formatTimeForDisplay(seg.startTime),
      end: formatTimeForDisplay(seg.endTime),
      available: true,
      price: 0,
      isSpecialPricing: false,
      chain: null,
      isChainFollowOn: true,
      segmentStart: seg.startTime,
      originalSlot: { start: seg.startTime, startTime: seg.startTime },
    });
  }

  return slots.sort(
    (a, b) =>
      timeToMinutes(slotRawStart(a) || "00:00") -
      timeToMinutes(slotRawStart(b) || "00:00"),
  );
});

const timingOptionsForGrid = computed(() =>
  isContinuousPackage.value ? continuousTimingOptions.value : timeSlots.value,
);

/** Morning (<12) / Afternoon (>=12) sections for scannable slot grid */
const timingSlotSections = computed(() => {
  const slots = timingOptionsForGrid.value;
  if (!slots.length) return [];

  const morning: any[] = [];
  const afternoon: any[] = [];
  for (const slot of slots) {
    const mins = timeToMinutes(slotRawStart(slot) || "00:00");
    if (mins < 12 * 60) morning.push(slot);
    else afternoon.push(slot);
  }

  const sections: Array<{ key: string; label: string; slots: any[] }> = [];
  if (morning.length) {
    sections.push({
      key: "morning",
      label: t("morning"),
      slots: morning,
    });
  }
  if (afternoon.length) {
    sections.push({
      key: "afternoon",
      label: t("afternoon"),
      slots: afternoon,
    });
  }
  return sections;
});

function continuousSlotTotalLabel(slot: any): string | null {
  if (!isContinuousPackage.value) return null;

  // Prefer real chain wall-clock (first start → last end), including buffers.
  const segs =
    slot.chain?.chain ||
    slot.originalSlot?.chain?.chain ||
    null;
  let mins = 0;
  if (Array.isArray(segs) && segs.length >= 2) {
    const first = segs[0];
    const last = segs[segs.length - 1];
    mins = Math.max(
      0,
      timeToMinutes(last?.endTime || "00:00") -
        timeToMinutes(first?.startTime || "00:00"),
    );
  }
  if (!mins) {
    mins =
      slot.chainTotalMinutes ||
      slot.originalSlot?.chainTotalMinutes ||
      continuousPackageWallMinutes(
        [...packageThemes.value].sort((a, b) => a.sequence - b.sequence),
      ) ||
      0;
  }
  if (!mins) return null;
  return t("minsTotal").replace("{n}", String(mins));
}

/** Shared chip label: start + duration subline (theme and package) */
function slotChipDurationLabel(slot: any): string | null {
  const continuous = continuousSlotTotalLabel(slot);
  if (continuous) return continuous;

  const startRaw =
    slotRawStart(slot) ||
    slot.originalSlot?.start ||
    "";
  const endRaw =
    slot.originalSlot?.end ||
    (typeof slot.end === "string" && !slot.end.includes(" ")
      ? slot.end
      : "");
  if (startRaw && endRaw) {
    const mins = Math.max(0, timeToMinutes(endRaw) - timeToMinutes(startRaw));
    if (mins > 0) return t("minsTotal").replace("{n}", String(mins));
  }
  if (themeDisplayDurationMinutes.value) {
    return t("minsTotal").replace(
      "{n}",
      String(themeDisplayDurationMinutes.value),
    );
  }
  return slot.end ? String(slot.end) : null;
}

function chainSegmentGapMinutes(
  prev: { endTime: string },
  next: { startTime: string },
): number {
  return Math.max(
    0,
    timeToMinutes(next.startTime) - timeToMinutes(prev.endTime),
  );
}

const selectSlot = (slot: any) => {
  // Break/chain hole: entersViaFollowOn snaps to previous bookable start.
  // Occupancy stays disabled (no entersViaFollowOn).
  if (!slot.available && !slot.entersViaFollowOn) return;
  if (isContinuousPackage.value && slot.isChainFollowOn) return;

  if (isMultipleSlotEnabled.value) {
    // Toggle: add if not selected, remove if already selected
    const index = selectedSlots.value.findIndex((s) => s.id === slot.id);
    if (index >= 0) {
      selectedSlots.value.splice(index, 1);
    } else {
      selectedSlots.value.push(slot);
    }
    // Keep selectedSlot in sync (last selected, or null if empty)
    selectedSlot.value =
      selectedSlots.value.length > 0
        ? selectedSlots.value[selectedSlots.value.length - 1]
        : null;
  } else {
    const chain = slot.chain || slot.originalSlot?.chain;
    if (isContinuousPackage.value && chain) {
      setSelectedChain(chain);
      // 12:30 hole → select previous start chip (e.g. 12:00)
      const startKey = normalizeHm(
        chain.startTime || chain.chain?.[0]?.startTime || "",
      );
      const startChip = startKey
        ? timeSlots.value.find((s) => slotRawStart(s) === startKey)
        : null;
      selectedSlot.value = startChip || slot;
    } else if (
      isContinuousPackage.value &&
      slot.entersViaFollowOn &&
      !slot.available
    ) {
      // Fallback: nearest earlier available chip in the grid
      const targetMins = timeToMinutes(slotRawStart(slot) || "00:00");
      const prev = [...timeSlots.value]
        .filter((s) => s.available && !s.isChainFollowOn)
        .filter(
          (s) => timeToMinutes(slotRawStart(s) || "00:00") < targetMins,
        )
        .sort(
          (a, b) =>
            timeToMinutes(slotRawStart(b) || "00:00") -
            timeToMinutes(slotRawStart(a) || "00:00"),
        )[0];
      if (prev) {
        selectSlot(prev);
        return;
      }
    } else {
      selectedSlot.value = slot;
      setSelectedChain(null);
    }
  }
};

// ============================================
// Cart holds (API + timers via composable)
// ============================================

function parseTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours || 0) * 60 + (minutes || 0);
}

function cleanExpiredHolds(): void {
  // Backend handles cleanup
}

function startHoldCountdown() {
  startHoldCountdownBase(() => handleHoldExpiry());
}

async function handleHoldExpiry() {
  // Release all multi-slot holds if any
  if (confirmedSlots.value.length > 0) {
    for (const slot of confirmedSlots.value) {
      if (slot.hold?.holdId) {
        releaseCartHold(slot.hold.holdId);
      }
    }
    confirmedSlots.value = [];
  }

  const expiredHoldId = confirmedSlot.value?.hold?.holdId;

  confirmedSlot.value = null;
  holdExpiresAt.value = null;
  holdCountdown.value = "10:00";

  await showModal({
    title: t("reservationExpired"),
    message: t("reservationExpiredMessage"),
    type: "warning",
    confirmText: t("ok"),
  });

  currentStep.value = 2; // Back to date & time selection

  // Release hold from storage
  if (expiredHoldId) {
    releaseCartHold(expiredHoldId);
  }
}

function startUnifiedCartHoldTimer(expiresAt: Date) {
  startUnifiedCartHoldTimerBase(
    expiresAt,
    () => handleUnifiedCartExpiry(),
    (exp) => {
      cart.value.forEach((item) => {
        if (item.hold) {
          item.hold.expiresAt = exp.toISOString();
        }
      });
    },
  );
}

async function handleUnifiedCartExpiry() {
  // Clear all cart items on expiry
  cart.value = [];
  unifiedCartHoldExpiresAt.value = null;
  unifiedCartHoldCountdown.value = "10:00";

  await showModal({
    title: t("reservationExpired"),
    message: t("cartExpiredMessage"),
    type: "warning",
    confirmText: t("ok"),
  });

  currentStep.value = 1; // Back to theme selection
}

function stopUnifiedCartHoldTimer() {
  stopUnifiedCartHoldTimerBase();
  unifiedCartHoldExpiresAt.value = null;
  unifiedCartHoldCountdown.value = "10:00";
}

function showHoldConfirmationDialog(): Promise<boolean> {
  prefetchTurnstileToken();
  const duration = studioStore.studio?.settings?.cart_hold_duration || 10;
  return showModal({
    title: t("reserveThisSlot"),
    message: `<b>${selectedSlot.value.start} - ${
      selectedSlot.value.end
    }</b>\n\n${t("reserveSlotMessage").replace(
      "{duration}",
      `<b>${duration}</b>`,
    )}`,
    type: "info",
    confirmText: t("yes"),
    cancelText: t("no"),
    showCancel: true,
  });
}

function showMultiSlotHoldConfirmationDialog(): Promise<boolean> {
  prefetchTurnstileToken();
  const duration = studioStore.studio?.settings?.cart_hold_duration || 10;
  const slotsList = selectedSlots.value
    .map((s) => `<b>${s.start} - ${s.end}</b>`)
    .join("<br>");
  return showModal({
    title: t("reserveTheseSlots") || "Tempah slot-slot ini?",
    message: `${slotsList}\n\n${(
      t("reserveSlotsMessage") || t("reserveSlotMessage")
    ).replace("{duration}", `<b>${duration}</b>`)}`,
    type: "info",
    confirmText: t("yes"),
    cancelText: t("no"),
    showCancel: true,
  });
}

function showAddToCartConfirmationDialog(): Promise<boolean> {
  const themeName = selectedTheme.value?.name || "";

  // Determine which slots are being added
  const slotsToAdd =
    isMultipleSlotEnabled.value && selectedSlots.value.length > 0
      ? selectedSlots.value
      : selectedSlot.value
        ? [selectedSlot.value]
        : [];

  const pax = paxCount.value;
  const duration = studioStore.studio?.settings?.cart_hold_duration || 10;

  let slotDetails = "";
  if (slotsToAdd.length > 1) {
    // List all selected slots
    const slotTimes = slotsToAdd
      .map((s) => `• ${s.start} - ${s.end}`)
      .join("<br>");
    slotDetails = `<b>${slotsToAdd.length} ${t(
      "sessions",
    )}</b><br>${slotTimes}`;
  } else if (slotsToAdd.length === 1) {
    slotDetails = `<b>${slotsToAdd[0].start} - ${slotsToAdd[0].end}</b>`;
  }

  return showModal({
    title: t("addToCartConfirm"),
    message: `<b>${themeName}</b>\n${slotDetails}\n<b>${pax} ${t(
      "pax",
    )}</b>\n\n${t("addToCartMessage").replace(
      "{duration}",
      `<b>${duration}</b>`,
    )}`,
    type: "info",
    confirmText: t("addToCart"),
    cancelText: t("cancel"),
    showCancel: true,
  });
}

// Coupon Functions
const handleApplyCoupon = async () => {
  if (!couponCode.value.trim()) return;

  isValidatingCoupon.value = true;
  couponError.value = "";
  validatedCoupon.value = null;
  selectedCouponItemIndex.value = null; // Reset selection

  try {
    // Calculate the subtotal to send to backend for min spend validation
    let subtotal = 0;
    let bookingDates: string[] = [];
    let items: { bookingDate: string; subtotal: number }[] | undefined;
    if (isCartModeEnabled.value && cart.value.length > 0) {
      subtotal = cart.value.reduce((sum, item) => sum + item.total, 0);
      bookingDates = cart.value.map((item) => item.date);
      // For partial apply (coupon with shoot date range), send per-item breakdown
      items = cart.value.map((item) => ({
        bookingDate: item.date,
        subtotal: item.total,
      }));
    } else {
      // Single mode: use full total (package, multi-slot, or single slot)
      subtotal = effectiveSingleModeTotal.value;
      if (isPackageMode.value && completedSessions.value.length > 0) {
        bookingDates = completedSessions.value.map((s) => s.date);
        items = completedSessions.value.map((s) => ({
          bookingDate: s.date,
          subtotal: s.sequence === 1 ? subtotal : 0,
        }));
      } else if (selectedDate.value) {
        bookingDates = [selectedDate.value];
      }
    }

    const coupon = await api.validateCoupon(
      couponCode.value,
      subtotal,
      bookingDates.length > 0 ? bookingDates : undefined,
      items,
    );
    validatedCoupon.value = coupon;

    // Auto-select item if only 1 item in cart (Cart Mode) or in Single Mode
    if (isCartModeEnabled.value && cart.value.length === 1) {
      selectedCouponItemIndex.value = 0;
    } else if (!isCartModeEnabled.value) {
      // Single mode doesn't need index, logic handles it
      selectedCouponItemIndex.value = 0; // Just to be safe
    }
    // If multiple items in cart, user must select
    // If multiple items in cart, user must select
  } catch (error: any) {
    console.error("Coupon validation failed:", error);
    // Try to get message from backend response
    const backendMessage =
      error.data?.message || error.response?._data?.message || error.message;

    if (backendMessage) {
      const lowerMsg = backendMessage.toLowerCase();
      if (
        lowerMsg.includes("invalid coupon") ||
        lowerMsg.includes("not found")
      ) {
        couponError.value = t("invalidCoupon");
      } else if (lowerMsg.includes("expired")) {
        couponError.value = t("couponExpired");
      } else if (lowerMsg.includes("limit reached")) {
        couponError.value = t("couponLimitReached");
      } else if (lowerMsg.includes("minimum spend")) {
        couponError.value = backendMessage;
      } else if (
        lowerMsg.includes("session date") ||
        lowerMsg.includes("select a slot first")
      ) {
        couponError.value = backendMessage;
      } else {
        couponError.value = backendMessage;
      }
    } else {
      couponError.value = t("invalidCoupon");
    }

    validatedCoupon.value = null;
  } finally {
    isValidatingCoupon.value = false;
  }
};

const removeCoupon = () => {
  validatedCoupon.value = null;
  couponCode.value = "";
  couponError.value = "";
  selectedCouponItemIndex.value = null;
};

// Cart Functions (only used when cart mode enabled)
const addToCart = async () => {
  if (!selectedTheme.value || !selectedDate.value) return;

  // Determine which slots to add
  const slotsToAdd =
    isMultipleSlotEnabled.value && selectedSlots.value.length > 0
      ? selectedSlots.value
      : selectedSlot.value
        ? [selectedSlot.value]
        : [];

  if (slotsToAdd.length === 0) return;

  try {
    isCreatingHold.value = true;
    let lastHold: any = null;

    // Use batch hold for all slots to add
    const slotsData = slotsToAdd.map((slot) => ({
      themeId: selectedTheme.value!.id,
      date: selectedDate.value!,
      startTime: parseTime(slot.start),
      endTime: parseTime(slot.end),
    }));

    const batchHolds = await createBatchCartHold(slotsData);

    const applyAddonsToThisSlot =
      addonsApplyTo.value === "all" || slotsToAdd.length === 1;

    for (let i = 0; i < slotsToAdd.length; i++) {
      const slot = slotsToAdd[i];
      const hold = batchHolds[i];

      lastHold = hold;

      // Calculate item total with date price modifier
      const extraPax = Math.max(
        0,
        paxCount.value - themeEffectiveBasePax.value,
      );
      const extraPaxCost = extraPax * selectedTheme.value.extra_pax_price;

      const useAddonsForThisItem =
        applyAddonsToThisSlot ||
        (addonsApplyTo.value === "firstOnly" && i === 0);
      let addonsTotal = 0;
      const addonsForItem: Record<string, number> = useAddonsForThisItem
        ? { ...selectedAddons.value }
        : {};
      if (useAddonsForThisItem) {
        for (const [id, qty] of Object.entries(selectedAddons.value)) {
          const addon = studioStore.addons.find((a) => a.id === id);
          if (addon && qty > 0) {
            addonsTotal += addon.price * qty;
          }
        }
      }

      // Use the slot price (already includes special pricing from backend)
      let sessionPrice =
        slot?.price ??
        selectedDurationOption.value?.base_price ??
        selectedTheme.value.base_price;

      const itemTotal = sessionPrice + extraPaxCost + addonsTotal;

      const dateInfo = selectedDateInfo.value;
      const durationOptionId = resolveAvailabilityDurationOptionId();

      const cartItem = {
        id: Date.now().toString() + "-" + slot.id,
        theme: selectedTheme.value,
        date: selectedDate.value,
        slot: slot,
        pax: paxCount.value,
        addons: addonsForItem,
        total: itemTotal,
        durationOptionId,
        dateInfo: dateInfo,
        hold: hold,
        specialPricing:
          specialPricingAmount.value !== 0
            ? {
                message: specialPricingMessage.value || "",
                amount: specialPricingAmount.value,
              }
            : undefined,
      };

      cart.value.push(cartItem);
    }

    // UNIFIED CART HOLD: Start/reset the unified timer with the new expiry time
    if (lastHold) {
      startUnifiedCartHoldTimer(new Date(lastHold.expiresAt));
    }

    // Reset selection for next item
    selectedTheme.value = null;
    selectedDurationOptionId.value = null;
    selectedDate.value = null;
    selectedSlot.value = null;
    selectedSlots.value = [];
    paxCount.value = 1;
    selectedAddons.value = {};
    timeSlots.value = [];
  } catch (error: unknown) {
    await handleHoldCreationFailure(error);
    if (selectedDate.value) {
      await selectDate(selectedDate.value);
    }
  } finally {
    isCreatingHold.value = false;
  }
};

const removeCartItem = async (index: number) => {
  const item = cart.value[index];

  // Release hold if exists
  if (item.hold?.holdId) {
    await releaseCartHold(item.hold.holdId);
  }

  cart.value.splice(index, 1);

  // Reset coupon selection if cart changes
  if (selectedCouponItemIndex.value === index) {
    selectedCouponItemIndex.value = null; // Selected item removed
  } else if (
    selectedCouponItemIndex.value !== null &&
    selectedCouponItemIndex.value > index
  ) {
    selectedCouponItemIndex.value--; // Shift index if needed
  }

  // If cart becomes empty, stop the unified timer
  if (cart.value.length === 0 && isCartModeEnabled.value) {
    stopUnifiedCartHoldTimer();
    currentStep.value = 1; // Go back to selection if empty
    removeCoupon(); // Remove coupon if cart is empty
  }
};

const addAnotherSession = () => {
  currentStep.value = 1; // Go to step 1
};

// Date scroller navigation
const scrollDates = (direction: "left" | "right") => {
  if (!dateScroller.value) return;
  const scrollAmount = 200; // pixels to scroll
  const currentScroll = dateScroller.value.scrollLeft;
  const newScroll =
    direction === "left"
      ? currentScroll - scrollAmount
      : currentScroll + scrollAmount;
  dateScroller.value.scrollTo({ left: newScroll, behavior: "smooth" });
};

// Scroll selected date to horizontal center of the date scroller
const scrollToSelectedDate = (dateStr?: string) => {
  const targetDate = dateStr || selectedDate.value;
  if (!dateScroller.value || !targetDate) return;

  nextTick(() => {
    const scroller = dateScroller.value;
    const selectedDateElement = scroller?.querySelector(
      `[data-date="${targetDate}"]`,
    ) as HTMLElement | null;

    if (!selectedDateElement || !scroller) return;

    const scrollerWidth = scroller.clientWidth;
    const maxScroll = Math.max(0, scroller.scrollWidth - scrollerWidth);
    const elementLeft = selectedDateElement.offsetLeft;
    const elementWidth = selectedDateElement.offsetWidth;
    const scrollPosition = elementLeft - scrollerWidth / 2 + elementWidth / 2;

    scroller.scrollTo({
      left: Math.min(maxScroll, Math.max(0, scrollPosition)),
      behavior: "smooth",
    });
  });
};

const CONTEXT_TIME_PILL_LIMIT = 3;

const contextBanner = computed(() => {
  if (isPackageMode.value && activePackage.value) {
    const pkg = activePackage.value;
    return {
      title: pkg.name,
      // Mode only. No theme progress, no current theme name.
      subtitle: isContinuousPackage.value
        ? t("packageContinuous")
        : t("packageSeparated"),
      image: pkg.images?.[0] || selectedTheme.value?.images?.[0] || null,
      alt: pkg.name,
    };
  }
  if (selectedTheme.value) {
    return {
      title: selectedTheme.value.name,
      subtitle: null as string | null,
      image: selectedTheme.value.images?.[0] || null,
      alt: selectedTheme.value.name,
    };
  }
  return null;
});

/** Sticky banner running total (theme/package + special date when known) */
const contextBannerPrice = computed(() => {
  if (isPackageMode.value && activePackage.value) {
    return Math.max(
      0,
      activePackage.value.basePrice + packageSpecialPricingApplied.value,
    );
  }
  if (!selectedTheme.value) return null;

  if (
    typeof selectedSlot.value?.price === "number" &&
    selectedSlot.value.price > 0
  ) {
    return selectedSlot.value.price;
  }

  if (isSpecialDateSelected.value && datePricingInfo.value?.length) {
    const info = datePricingInfo.value[0]!;
    if (info.minPrice === info.maxPrice) return info.minPrice;
    return info.minPrice;
  }

  return selectedTheme.value.base_price;
});

const dateStripMonthLabel = computed(() => {
  const focus = selectedDate.value || dates.value[0]?.date;
  if (!focus) return "";
  const d = new Date(focus + "T00:00:00");
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("default", { month: "long", year: "numeric" });
});

const hasSpecialDatesInStrip = computed(() => {
  if (isPackageMode.value && !activePackage.value?.applySpecialPricing) {
    return false;
  }
  return dates.value.some((d) => d.isSpecial && !d.isBlackout);
});

const contextSchedule = computed(() => {
  if (!selectedDate.value) return null;

  if (
    isContinuousPackage.value &&
    selectedChain.value?.chain?.length &&
    selectedSlot.value
  ) {
    const chain = selectedChain.value.chain;
    const first = chain[0]!;
    const last = chain[chain.length - 1]!;
    return {
      date: formatDate(selectedDate.value),
      pills: [] as string[],
      more: 0,
      singleTime: `${formatTimeForDisplay(first.startTime)} - ${formatTimeForDisplay(last.endTime)}`,
    };
  }

  const hasMulti =
    isMultipleSlotEnabled.value && selectedSlots.value.length > 0;
  const hasSingle = !isMultipleSlotEnabled.value && selectedSlot.value;
  if (!hasMulti && !hasSingle) return null;

  if (hasMulti) {
    const slots = [...selectedSlots.value].sort((a, b) =>
      String(a.start).localeCompare(String(b.start)),
    );
    return {
      date: formatDate(selectedDate.value),
      pills: slots.slice(0, CONTEXT_TIME_PILL_LIMIT).map((s) => s.start),
      more: Math.max(0, slots.length - CONTEXT_TIME_PILL_LIMIT),
      singleTime: null as string | null,
    };
  }

  return {
    date: formatDate(selectedDate.value),
    pills: [] as string[],
    more: 0,
    singleTime: `${selectedSlot.value.start} - ${selectedSlot.value.end}`,
  };
});

// Helper function to parse time
const parseTime = (timeStr: string): string => {
  if (!timeStr) return "09:00";
  // Remove AM/PM and spaces
  let time = timeStr.replace(/\s*(AM|PM)\s*/i, "");
  const timeParts = time.split(":");
  if (timeParts.length !== 2) return "09:00";

  const hours = Number(timeParts[0]);
  const minutes = Number(timeParts[1]);

  if (isNaN(hours) || isNaN(minutes)) return "09:00";

  // If PM and not 12:xx, add 12 hours
  if (timeStr.toUpperCase().includes("PM") && hours !== 12) {
    time = `${String(hours + 12).padStart(2, "0")}:${String(minutes).padStart(
      2,
      "0",
    )}`;
  } else if (timeStr.toUpperCase().includes("AM") && hours === 12) {
    // Handle 12:xx AM -> 00:xx
    time = `00:${String(minutes).padStart(2, "0")}`;
  } else {
    time = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(
      2,
      "0",
    )}`;
  }
  return time;
};

const packageQuoteItems = computed(() => {
  if (!isPackageMode.value || !activePackage.value?.applySpecialPricing) {
    return [];
  }

  const toQuoteHm = (raw: string | undefined, fallback: string) => {
    const value = (raw || fallback).trim();
    if (!value) return fallback;
    const normalized =
      value.includes("AM") || value.includes("PM") ? parseTime(value) : value;
    return normalizeHm(normalized) || fallback;
  };

  if (
    isContinuousPackage.value &&
    selectedChain.value?.chain?.length &&
    selectedDate.value
  ) {
    return selectedChain.value.chain.map((seg) => ({
      themeId: seg.themeId,
      bookingDate: selectedDate.value!,
      startTime: toQuoteHm(seg.startTime, "09:00"),
      endTime: toQuoteHm(seg.endTime, "09:30"),
    }));
  }

  const draft = buildCurrentPackageDraft();
  const sessions = allSessionsIncludingCurrent(draft);
  return sessions
    .filter((s) => !!s.date && !!(s.slot?.start || s.slot?.originalSlot?.start))
    .map((s) => ({
      themeId: s.theme.id,
      bookingDate: s.date,
      startTime: toQuoteHm(s.slot?.start || s.slot?.originalSlot?.start, "09:00"),
      endTime: toQuoteHm(s.slot?.end || s.slot?.originalSlot?.end, "09:30"),
    }));
});

let packageQuoteNonce = 0;
watch(
  () =>
    JSON.stringify({
      packageId: activePackage.value?.applySpecialPricing
        ? activePackage.value.id
        : null,
      items: packageQuoteItems.value,
    }),
  async (serialized) => {
    const parsed = JSON.parse(serialized) as {
      packageId: string | null;
      items: Array<{
        themeId: string;
        bookingDate: string;
        startTime: string;
        endTime: string;
      }>;
    };
    if (!parsed.packageId || parsed.items.length === 0) {
      setPackageSpecialPricing(0, null);
      return;
    }

    const nonce = ++packageQuoteNonce;
    try {
      const quote = await api.quotePackagePrice(parsed.packageId, parsed.items);
      if (nonce !== packageQuoteNonce) return;
      setPackageSpecialPricing(
        quote.specialPricingApplied,
        quote.specialPricingLabel,
      );
    } catch (error) {
      if (nonce !== packageQuoteNonce) return;
      console.warn("Failed to quote package special pricing:", error);
    }
  },
  { immediate: true },
);

const nextStep = async () => {
  const maxStep = isCartModeEnabled.value ? 7 : 6; // Cart mode: 7 steps, Single mode: 6 steps

  // Continuous + reorder: lock order before leaving catalog
  if (
    currentStep.value === 1 &&
    isContinuousPackage.value &&
    canReorderThemes.value &&
    !orderConfirmed.value
  ) {
    confirmThemeOrder();
    syncPackageThemeFromOrder();
  }

  // ============================================
  // Step 2 -> 3: Continuous package holds (cart + single)
  // ============================================
  if (
    currentStep.value === 2 &&
    isContinuousPackage.value &&
    selectedChain.value
  ) {
    if (!selectedDate.value || !selectedSlot.value) return;

    if (!isCartModeEnabled.value) {
      const confirmed = await showHoldConfirmationDialog();
      if (!confirmed) {
        discardCachedTurnstileToken();
        return;
      }
    }

    try {
      isCreatingHold.value = true;
      const slotsData = selectedChain.value.chain.map((seg) => ({
        themeId: seg.themeId,
        date: selectedDate.value!,
        startTime: parseTime(seg.startTime),
        endTime: parseTime(seg.endTime),
      }));
      const batchHolds = await createBatchCartHold(slotsData);
      const chainWithHolds = {
        startTime: selectedChain.value.startTime,
        chain: selectedChain.value.chain.map((seg, index) => ({
          ...seg,
          hold: batchHolds[index],
        })),
      };
      setSelectedChain(chainWithHolds as any);

      const firstSeg = chainWithHolds.chain[0];
      const firstHold = batchHolds[0];
      // Do not spread selectedSlot: its originalSlot.end is the full chain window
      // end, which later poisoned batch checkout via parseSlotTime.
      confirmedSlot.value = {
        id: `chain-${firstSeg?.themeId}-${firstSeg?.startTime}`,
        start: firstSeg?.startTime,
        end: firstSeg?.endTime,
        available: true,
        price: 0,
        hold: firstHold,
      };
      holdExpiresAt.value = new Date(
        batchHolds[batchHolds.length - 1]!.expiresAt,
      );
      if (!isCartModeEnabled.value) {
        startHoldCountdown();
      }

      for (const seg of chainWithHolds.chain) {
        const theme = resolveTheme(studioStore.themes, seg.themeId);
        if (!theme) continue;
        const existing = completedSessions.value.find(
          (s) => s.sequence === seg.sequence,
        );
        stashCurrentSession({
          theme,
          sequence: seg.sequence,
          date: selectedDate.value!,
          slot: {
            id: `chain-${seg.themeId}-${seg.startTime}`,
            start: seg.startTime,
            end: seg.endTime,
            available: true,
            price: 0,
            hold: (seg as any).hold,
          },
          pax: existing?.pax ?? (activePackage.value?.basePax || theme.base_pax || 1),
          addons: existing?.addons ? { ...existing.addons } : {},
          hold: (seg as any).hold,
          extrasTotal: existing?.extrasTotal ?? 0,
        });
      }

      await enterPackageDetailsStep();
    } catch (error: any) {
      try {
        await api.releaseSessionHolds(getSessionId());
      } catch (releaseErr) {
        console.error("Failed to release continuous chain holds:", releaseErr);
      }
      setSelectedChain(null);
      confirmedSlot.value = null;
      holdExpiresAt.value = null;
      stopHoldCountdown();

      await handleHoldCreationFailure(error);
      if (selectedDate.value) {
        await selectDate(selectedDate.value);
      }
    } finally {
      isCreatingHold.value = false;
    }
    return;
  }

  // ============================================
  // Step 2 -> 3: Create hold for single mode
  // ============================================
  if (currentStep.value === 2 && !isCartModeEnabled.value) {
    // Multi-slot mode: create holds for all selected slots
    if (isMultipleSlotEnabled.value) {
      if (selectedSlots.value.length === 0) return;

      const confirmed = await showMultiSlotHoldConfirmationDialog();
      if (!confirmed) {
        discardCachedTurnstileToken();
      }
      if (confirmed) {
        try {
          isCreatingHold.value = true;

          // Use batch hold for all selected slots
          const slotsData = selectedSlots.value.map((slot) => ({
            themeId: selectedTheme.value!.id,
            date: selectedDate.value!,
            startTime: parseTime(slot.start),
            endTime: parseTime(slot.end),
          }));

          const batchHolds = await createBatchCartHold(slotsData);

          // Map back to slots with their specific hold data
          const holds = selectedSlots.value.map((slot, index) => ({
            ...slot,
            hold: batchHolds[index],
          }));

          confirmedSlots.value = holds;
          // Also set confirmedSlot to first for backward compat
          confirmedSlot.value = holds[0];
          holdExpiresAt.value = new Date(
            holds[holds.length - 1].hold.expiresAt,
          );

          startHoldCountdown();
          currentStep.value++;
        } catch (error: unknown) {
          await handleHoldCreationFailure(error);
        } finally {
          isCreatingHold.value = false;
        }
      }
      return;
    }

    // Single slot mode: existing logic
    if (!selectedSlot.value) return;

    const confirmed = await showHoldConfirmationDialog();

    if (!confirmed) {
      discardCachedTurnstileToken();
    }

    if (confirmed) {
      try {
        isCreatingHold.value = true;

        const hold = await createCartHold({
          studioId: studioStore.studio!.id,
          themeId: selectedTheme.value!.id,
          date: selectedDate.value!,
          startTime: parseTime(selectedSlot.value.start),
          endTime: parseTime(selectedSlot.value.end),
        });

        confirmedSlot.value = {
          ...selectedSlot.value,
          hold: hold,
        };
        holdExpiresAt.value = new Date(hold.expiresAt);

        startHoldCountdown();

        // Separated package: schedule each set, then one shared pax/addons step
        if (isPackageMode.value && !isContinuousPackage.value) {
          stashPackageScheduleDraft();
          if (!isLastPackageTheme.value) {
            advanceSequence();
            await beginNextPackageTheme();
            return;
          }
          await enterPackageDetailsStep();
          return;
        }

        currentStep.value++;
      } catch (error: unknown) {
        await handleHoldCreationFailure(error);
      } finally {
        isCreatingHold.value = false;
      }
    }
    return;
  }

  // Cart mode + separated package: reserve slot holds then advance each set cleanly
  if (
    currentStep.value === 2 &&
    isCartModeEnabled.value &&
    isPackageMode.value &&
    !isContinuousPackage.value
  ) {
    if (!selectedSlot.value || !selectedDate.value) return;
    try {
      isCreatingHold.value = true;
      await createCartHold({
        studioId: studioStore.studio!.id,
        themeId: selectedTheme.value!.id,
        date: selectedDate.value!,
        startTime: parseTime(selectedSlot.value.start),
        endTime: parseTime(selectedSlot.value.end),
      });
    } catch (error: unknown) {
      await handleHoldCreationFailure(error);
      return;
    } finally {
      isCreatingHold.value = false;
    }
    stashPackageScheduleDraft();
    if (!isLastPackageTheme.value) {
      advanceSequence();
      await beginNextPackageTheme();
      return;
    }
    await enterPackageDetailsStep();
    return;
  }

  // Validate customer form before proceeding from customer info step
  if (
    (isCartModeEnabled.value && currentStep.value === 5) ||
    (!isCartModeEnabled.value && currentStep.value === 4)
  ) {
    if (!validateCustomerForm()) {
      return; // Don't proceed if validation fails
    }
  }

  if (currentStep.value < maxStep) {
    // Package wizard: one shared pax/addons step for the whole package
    if (isPackageMode.value && currentStep.value === 3) {
      await applyPackageLevelDetailsToAllSessions({
        pax: paxCount.value,
        addons: { ...selectedAddons.value },
      });

      if (packageEditReturnStep.value != null) {
        applySameDetailsToRemainingSets.value = false;
        packageDetailsTemplate.value = null;
        returnFromPackageSessionEdit();
        return;
      }

      await finishPackageAfterAllThemeDetails();
      return;
    }

    // Cart mode: After step 3, show confirmation then add to cart and go to step 4
    if (isCartModeEnabled.value && currentStep.value === 3) {
      // Show confirmation dialog before adding to cart
      const confirmed = await showAddToCartConfirmationDialog();

      if (confirmed) {
        await addToCart();
        currentStep.value = 4;
      }
    } else {
      currentStep.value++;
    }
  } else {
    // Handle Payment and Booking Creation
    if (isCartModeEnabled.value) {
      // Cart mode: Create bookings for all cart items
      if (cart.value.length === 0) {
        return;
      }

      isProcessingPayment.value = true;

      try {
        // Calculate proportional discount for each cart item (supports partial apply by shoot date)
        const calculateProportionalDiscount = (itemIndex: number): number => {
          if (!validatedCoupon.value) return 0;

          const cartTotalAmount = cart.value.reduce(
            (sum, item) => sum + item.total,
            0,
          );
          if (
            validatedCoupon.value.min_spend &&
            cartTotalAmount < validatedCoupon.value.min_spend
          ) {
            return 0; // Min spend not met
          }

          // Partial apply: discount only on eligible items (by shoot date range)
          const eligibleIndices = validatedCoupon.value.eligible_indices;
          const eligibleSubtotal = validatedCoupon.value.eligible_subtotal;
          const totalDiscount = validatedCoupon.value.discount_amount ?? 0;

          if (
            eligibleIndices != null &&
            eligibleIndices.length > 0 &&
            eligibleSubtotal != null &&
            eligibleSubtotal > 0 &&
            totalDiscount > 0
          ) {
            if (!eligibleIndices.includes(itemIndex)) return 0;
            const pos = eligibleIndices.indexOf(itemIndex);
            const itemTotal = cart.value[itemIndex].total;
            // Last eligible item gets remainder so sum matches totalDiscount exactly
            if (pos === eligibleIndices.length - 1) {
              let assigned = 0;
              for (let i = 0; i < eligibleIndices.length - 1; i++) {
                const sub = cart.value[eligibleIndices[i]].total;
                assigned += Math.round(
                  (totalDiscount * sub) / eligibleSubtotal,
                );
              }
              return Math.max(0, totalDiscount - assigned);
            }
            const proportion = itemTotal / eligibleSubtotal;
            return Math.round(totalDiscount * proportion);
          }

          // No partial apply: distribute discount across full cart
          const itemTotal = cart.value[itemIndex].total;
          const proportion = itemTotal / cartTotalAmount;
          let discount = 0;
          if (validatedCoupon.value.type === "percentage") {
            discount = cartTotalAmount * (validatedCoupon.value.value / 100);
          } else {
            discount = validatedCoupon.value.value;
          }
          discount = Math.min(discount, cartTotalAmount);
          return Math.round(discount * proportion);
        };

        // Package cart: only when every item belongs to the same package group
        const packageCartId = cart.value[0]?.packageId;
        const packageGroupId = cart.value[0]?.bookingGroupId;
        const isPurePackageCart = !!(
          packageCartId &&
          packageGroupId &&
          cart.value.every(
            (item) =>
              item.packageId === packageCartId &&
              item.bookingGroupId === packageGroupId,
          )
        );

        // Prepare batch booking request
        const batchRequest: BatchBookingRequest = {
          customer_name: customerInfo.value.name,
          customer_phone: customerInfo.value.phone,
          customer_email: customerInfo.value.email || "",
          customer_notes: customerInfo.value.notes || "",
          consent_tc: termsAccepted.value,
          consent_marketing: false,
          session_id: getSessionId(),
          package_id: isPurePackageCart ? packageCartId : undefined,
          booking_group_id: isPurePackageCart ? packageGroupId : undefined,
          items: cart.value.map((item, i) => {
            const selectedAddonsArray = Object.entries(item.addons)
              .filter(([_, qty]) => qty > 0)
              .map(([addonId, quantity]) => ({
                addon_id: addonId,
                quantity: quantity as number,
              }));

            // Prefer top-level start/end. originalSlot.end on continuous chips is
            // the full package window, not this theme's segment end.
            const slotStart = item.slot?.start || item.slot?.originalSlot?.start || "09:00";
            const slotEnd = item.slot?.end || item.slot?.originalSlot?.end || "09:30";
            const startTime = normalizeHm(
              slotStart.includes("AM") || slotStart.includes("PM")
                ? parseTime(slotStart)
                : slotStart,
            );
            const endTime = normalizeHm(
              slotEnd.includes("AM") || slotEnd.includes("PM")
                ? parseTime(slotEnd)
                : slotEnd,
            );

            // Calculate proportional discount for this item
            const itemDiscount = calculateProportionalDiscount(i);

            return {
              theme_id: item.theme.id,
              booking_date: item.date,
              start_time: startTime,
              end_time: endTime,
              pax_count: item.pax,
              selected_addons: selectedAddonsArray,
              coupon_code:
                validatedCoupon.value && itemDiscount > 0
                  ? validatedCoupon.value.code
                  : undefined,
              discount_amount: itemDiscount > 0 ? itemDiscount : undefined,
              subtotal: item.total,
              referral_code: getReferralCode(),
              package_sequence: isPurePackageCart
                ? item.packageSequence
                : undefined,
              duration_option_id:
                !isPurePackageCart && item.durationOptionId
                  ? item.durationOptionId
                  : undefined,
            };
          }),
        };


        const totalPaymentAmount =
          paymentAmount.value <= 0 ? 0 : paymentAmount.value;

        const { result } = await submitPublicBookingCheckout({
          batchRequest,
          paymentType: effectivePaymentType.value,
          amount: totalPaymentAmount,
          clearBookingState,
        });
        applyCheckoutResult(router, result);
        return;
      } catch (error: any) {
        console.error("Failed to create bookings:", error);

        if (isPaymentUnavailableError(error)) {
          router.push("/payment/failed?error=payment_unavailable");
          return;
        }

        const errorMessage = error.data?.message || error.message || "";
        if (isSlotUnavailableError(error)) {
          await showModal({
            title: t("slotNoLongerAvailable"),
            message: t("slotNoLongerAvailableMessage"),
            type: "warning",
            confirmText: t("ok"),
          });
          return;
        }

        await showModal({
          title: t("error") || "Error",
          message:
            errorMessage ||
            t("bookingFailed") ||
            "Failed to create booking. Please try again.",
          type: "error",
          confirmText: t("ok") || "OK",
        });
      } finally {
        isProcessingPayment.value = false;
      }
    } else {
      // Single mode: Create booking(s)
      if (isPackageMode.value) {
        await applyPackageLevelDetailsToAllSessions({
          pax: paxCount.value,
          addons: { ...selectedAddons.value },
        });
        const sessions = [...completedSessions.value].sort(
          (a, b) => a.sequence - b.sequence,
        );
        if (!activePackage.value || sessions.length === 0) return;

        isProcessingPayment.value = true;
        try {
          const toApiTime = (raw: string | undefined, fallback: string) => {
            const value = (raw || fallback).trim();
            if (!value) return fallback;
            const normalized = value.includes("AM") || value.includes("PM")
              ? parseTime(value)
              : value;
            return normalizeHm(normalized) || fallback;
          };

          // Prefer top-level start/end (segment times). originalSlot.end on chain
          // chips is the full package window end, not this theme's end.
          const parseSlotTime = (slot: any, key: "start" | "end") => {
            const fallback = key === "start" ? "09:00" : "09:30";
            return toApiTime(
              slot?.[key] || slot?.originalSlot?.[key],
              fallback,
            );
          };

          const chainSegTime = (
            sequence: number,
            key: "startTime" | "endTime",
          ): string | null => {
            const seg = selectedChain.value?.chain?.find(
              (s) => s.sequence === sequence,
            );
            if (!seg?.[key]) return null;
            return toApiTime(seg[key], key === "startTime" ? "09:00" : "09:30");
          };

          const batchRequest: BatchBookingRequest = {
            customer_name: customerInfo.value.name,
            customer_phone: customerInfo.value.phone,
            customer_email: customerInfo.value.email || "",
            customer_notes: customerInfo.value.notes || "",
            consent_tc: termsAccepted.value,
            consent_marketing: false,
            session_id: getSessionId(),
            package_id: activePackage.value.id,
            booking_group_id: bookingGroupId.value || undefined,
            items: sessions.map((session) => {
              const addonsArray = Object.entries(session.addons)
                .filter(([_, qty]) => qty > 0)
                .map(([addonId, quantity]) => ({
                  addon_id: addonId,
                  quantity: quantity as number,
                }));
              const rowBase =
                session.sequence === 1
                  ? Math.max(
                      0,
                      activePackage.value!.basePrice +
                        packageSpecialPricingApplied.value,
                    )
                  : 0;
              const startTime =
                (isContinuousPackage.value &&
                  chainSegTime(session.sequence, "startTime")) ||
                parseSlotTime(session.slot, "start");
              const endTime =
                (isContinuousPackage.value &&
                  chainSegTime(session.sequence, "endTime")) ||
                parseSlotTime(session.slot, "end");
              return {
                theme_id: session.theme.id,
                booking_date: session.date,
                start_time: startTime,
                end_time: endTime,
                pax_count: session.pax,
                selected_addons: addonsArray,
                coupon_code: validatedCoupon.value?.code,
                subtotal: rowBase + session.extrasTotal,
                referral_code: getReferralCode(),
                package_sequence: session.sequence,
              };
            }),
          };

          const amountToSend =
            paymentAmount.value <= 0 ? 0 : paymentAmount.value;
          const { result } = await submitPublicBookingCheckout({
            batchRequest,
            paymentType: effectivePaymentType.value,
            amount: amountToSend,
            clearBookingState: clearPersistedBookingState,
          });
          clearPackage();
          applyCheckoutResult(router, result);
        } catch (error: any) {
          console.error("Failed to create package bookings:", error);
          if (isPaymentUnavailableError(error)) {
            router.push("/payment/failed?error=payment_unavailable");
            return;
          }
          if (isSlotUnavailableError(error)) {
            await showModal({
              title: t("slotNoLongerAvailable"),
              message: t("slotNoLongerAvailableMessage"),
              type: "warning",
              confirmText: t("ok"),
            });
            return;
          }
          await showModal({
            title: t("error") || "Error",
            message:
              error.data?.message ||
              error.message ||
              t("bookingFailed") ||
              "Failed to create booking. Please try again.",
            type: "error",
            confirmText: t("ok") || "OK",
          });
        } finally {
          isProcessingPayment.value = false;
        }
        return;
      }

      if (!selectedTheme.value || !selectedDate.value) {
        return;
      }

      // Determine slots to book (multi-slot or single)
      const slotsToBook =
        isMultipleSlotEnabled.value && confirmedSlots.value.length > 0
          ? confirmedSlots.value
          : selectedSlot.value
            ? [confirmedSlot.value || selectedSlot.value]
            : [];

      if (slotsToBook.length === 0) return;

      isProcessingPayment.value = true;

      try {
        // Calculate proportional discount for each booking (distribute remainder sen evenly)
        const calculateProportionalDiscount = (index: number): number => {
          if (!validatedCoupon.value || slotsToBook.length === 0) return 0;
          const totalDiscount = discountAmount.value;
          const count = slotsToBook.length;
          const base = Math.floor(totalDiscount / count);
          const remainder = totalDiscount - base * count;
          return index < remainder ? base + 1 : base;
        };

        // Full addons array (used when apply to all or for first slot)
        const fullAddonsArray = Object.entries(selectedAddons.value)
          .filter(([_, qty]) => qty > 0)
          .map(([addonId, quantity]) => ({
            addon_id: addonId,
            quantity: quantity as number,
          }));

        // Prepare batch booking request
        const batchRequest: BatchBookingRequest = {
          customer_name: customerInfo.value.name,
          customer_phone: customerInfo.value.phone,
          customer_email: customerInfo.value.email || "",
          customer_notes: customerInfo.value.notes || "",
          consent_tc: termsAccepted.value,
          consent_marketing: false,
          session_id: getSessionId(),
          items: slotsToBook.map((slot, i) => {
            const useAddonsForThisSlot =
              addonsApplyTo.value === "all" ||
              (addonsApplyTo.value === "firstOnly" && i === 0);
            const selectedAddonsForItem = useAddonsForThisSlot
              ? fullAddonsArray
              : [];

            // Per-slot subtotal for backend coupon validation / distribution
            const slotSubtotal = useAddonsForThisSlot
              ? currentItemTotal.value
              : currentItemTotal.value - addonsTotal.value;

            // Parse time from slot
            const slotStart =
              slot?.originalSlot?.start || slot?.start || "09:00";
            const slotEnd = slot?.originalSlot?.end || slot?.end || "09:30";
            const startTime =
              slotStart.includes("AM") || slotStart.includes("PM")
                ? parseTime(slotStart)
                : slotStart;
            const endTime =
              slotEnd.includes("AM") || slotEnd.includes("PM")
                ? parseTime(slotEnd)
                : slotEnd;

            // Calculate proportional discount for this item
            const itemDiscount = calculateProportionalDiscount(i);

            const durationOptionId = resolveAvailabilityDurationOptionId();
            return {
              theme_id: selectedTheme.value.id,
              booking_date: selectedDate.value,
              start_time: startTime,
              end_time: endTime,
              pax_count: paxCount.value,
              selected_addons: selectedAddonsForItem,
              coupon_code: validatedCoupon.value?.code,
              discount_amount: itemDiscount > 0 ? itemDiscount : undefined,
              subtotal: slotSubtotal,
              referral_code: getReferralCode(),
              duration_option_id: durationOptionId,
            };
          }),
        };


        const amountToSend =
          paymentAmount.value <= 0 ? 0 : paymentAmount.value;

        const { result } = await submitPublicBookingCheckout({
          batchRequest,
          paymentType: effectivePaymentType.value,
          amount: amountToSend,
          clearBookingState,
        });
        applyCheckoutResult(router, result);
        return;
      } catch (error: any) {
        console.error("Failed to create booking:", error);

        if (isPaymentUnavailableError(error)) {
          router.push("/payment/failed?error=payment_unavailable");
          return;
        }

        const errorMessage = error.data?.message || error.message || "";
        if (isSlotUnavailableError(error)) {
          await showModal({
            title: t("slotNoLongerAvailable"),
            message: t("slotNoLongerAvailableMessage"),
            type: "warning",
            confirmText: t("ok"),
          });
          return;
        }

        await showModal({
          title: t("error") || "Error",
          message:
            errorMessage ||
            t("bookingFailed") ||
            "Failed to create booking. Please try again.",
          type: "error",
          confirmText: t("ok") || "OK",
        });
      } finally {
        isProcessingPayment.value = false;
      }
    }
  }
};

const prevStep = async () => {
  if (currentStep.value > 1) {
    // Cancel package theme edit: leave date/pax step back to summary/customer
    if (
      isPackageMode.value &&
      packageEditReturnStep.value != null &&
      (currentStep.value === 2 || currentStep.value === 3)
    ) {
      returnFromPackageSessionEdit();
      return;
    }

    // If going back from step 3 (Pax & Addons) to step 2 (Time) in single mode with active hold
    // ONLY show warning when going from step 3 to step 2
    if (
      currentStep.value === 3 &&
      !isCartModeEnabled.value &&
      (confirmedSlot.value || confirmedSlots.value.length > 0)
    ) {
      const confirmGoBack = await showModal({
        title: t("goingBackWillRelease"),
        message: t("goingBackMessage"),
        type: "warning",
        confirmText: t("yes"),
        cancelText: t("no"),
        showCancel: true,
      });

      if (!confirmGoBack) return;

      // Release all multi-slot holds
      if (confirmedSlots.value.length > 0) {
        for (const slot of confirmedSlots.value) {
          if (slot.hold?.holdId) {
            await releaseCartHold(slot.hold.holdId);
          }
        }
        confirmedSlots.value = [];
      }
      // Release single slot hold
      if (confirmedSlot.value?.hold?.holdId) {
        await releaseCartHold(confirmedSlot.value.hold.holdId);
      }
      confirmedSlot.value = null;
      holdExpiresAt.value = null;
      stopHoldCountdown();
    }

    currentStep.value--;
    // In cart mode, if going back from step 4 and cart is empty, go to step 1
    if (
      isCartModeEnabled.value &&
      currentStep.value === 4 &&
      cartItemCount.value === 0
    ) {
      currentStep.value = 1;
    }

    // Package: returning to pax step loads package-level details (seq 1 pricing)
    if (isPackageMode.value && currentStep.value === 3) {
      await enterPackageDetailsStep();
    }
  } else {
    router.back();
  }
};

const handleChangeTheme = async () => {
  if (
    !isCartModeEnabled.value &&
    (confirmedSlot.value || confirmedSlots.value.length > 0)
  ) {
    const confirmChange = await showModal({
      title: t("goingBackWillRelease"),
      message: t("goingBackMessage"),
      type: "warning",
      confirmText: t("yes"),
      cancelText: t("no"),
      showCancel: true,
    });

    if (!confirmChange) return;

    // Release all multi-slot holds
    if (confirmedSlots.value.length > 0) {
      for (const slot of confirmedSlots.value) {
        if (slot.hold?.holdId) {
          await releaseCartHold(slot.hold.holdId);
        }
      }
      confirmedSlots.value = [];
    }
    // Release single slot hold
    if (confirmedSlot.value?.hold?.holdId) {
      await releaseCartHold(confirmedSlot.value.hold.holdId);
    }
    confirmedSlot.value = null;
    holdExpiresAt.value = null;
    stopHoldCountdown();
  }

  // Release holds from completed package sessions
  for (const session of completedSessions.value) {
    if (session.hold?.holdId) {
      await releaseCartHold(session.hold.holdId);
    }
  }
  clearPackage();
  selectedTheme.value = null;
  selectedDate.value = null;
  selectedSlot.value = null;
  selectedSlots.value = [];
  selectedAddons.value = {};
  currentStep.value = 1;
};

// Calculations

// Maximum pax allowed based on theme / package settings
const maxPax = computed(() => {
  if (isPackageMode.value && activePackage.value) {
    const pkg = activePackage.value;
    if (pkg.strictMaxPeople) {
      return pkg.basePax || 1;
    }
    if (pkg.maxTotalPeople != null && pkg.maxTotalPeople > 0) {
      return pkg.maxTotalPeople;
    }
    // Extras allowed but max unset: fall back to lowest theme capacity
    if (packageThemes.value.length > 0) {
      const limits = packageThemes.value.map((meta) => {
        const theme = resolveTheme(studioStore.themes, meta.themeId);
        return theme ? maxPaxForTheme(theme) : pkg.basePax || 1;
      });
      return Math.max(pkg.basePax || 1, Math.min(...limits));
    }
    return pkg.basePax || 1;
  }

  if (!selectedTheme.value) return 1;

  // If strictMaxPeople is true, max is base_pax (no extra pax allowed)
  // If strictMaxPeople is false, max is max_total_people
  if (selectedTheme.value.strict_max_people) {
    return themeEffectiveBasePax.value;
  }

  return Math.max(
    themeEffectiveBasePax.value,
    selectedTheme.value.max_total_people || themeEffectiveBasePax.value,
  );
});

const extraPaxCost = computed(() => {
  if (isPackageMode.value && activePackage.value) {
    const extra = Math.max(
      0,
      paxCount.value - (activePackage.value.basePax || 0),
    );
    return extra * (activePackage.value.extraPaxPrice || 0);
  }
  if (!selectedTheme.value) return 0;
  const extra = Math.max(
    0,
    paxCount.value - themeEffectiveBasePax.value,
  );
  return extra * selectedTheme.value.extra_pax_price;
});

function clampPaxValue(raw: number): number {
  const cap = Math.max(1, maxPax.value || 1);
  if (!Number.isFinite(raw)) return Math.min(Math.max(1, paxCount.value), cap);
  return Math.min(Math.max(1, Math.round(raw)), cap);
}

function onPaxInput(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  if (value === "") return;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return;
  paxCount.value = clampPaxValue(parsed);
}

function commitPaxInput(event: Event) {
  const input = event.target as HTMLInputElement;
  const parsed = Number(input.value);
  const clamped = input.value === "" ? 1 : clampPaxValue(parsed);
  paxCount.value = clamped;
  input.value = String(clamped);
}

const addonsTotal = computed(() => {
  let total = 0;
  for (const [id, qty] of Object.entries(selectedAddons.value)) {
    const addon = studioStore.addons.find((a) => a.id === id);
    if (addon && qty > 0) {
      total += addon.price * qty;
    }
  }
  return total;
});

// Current item total (for cart mode)
const currentItemTotal = computed(() => {
  if (!selectedTheme.value) return 0;

  // Package mode: theme base is replaced by package base (counted once at payable total)
  if (isPackageMode.value) {
    return extraPaxCost.value + addonsTotal.value;
  }

  // Use the slot price (already includes special pricing from backend)
  // If the selected slot has a price from the backend, use that
  // Otherwise fall back to theme base_price
  let sessionPrice =
    selectedSlot.value?.price ??
    selectedDurationOption.value?.base_price ??
    selectedTheme.value.base_price;

  // Safeguard: when chip fee is absorbed, if slot price is exactly theme base + 100
  // (single slot, no addons, no extra pax), treat as theme base so we don't show
  // a spurious RM1 that isn't being charged (avoids RM49 theme showing RM50).
  const base =
    selectedDurationOption.value?.base_price ?? selectedTheme.value.base_price;
  const chipAbsorbed =
    studioStore.websiteSettings?.chipFeeMode != null &&
    String(studioStore.websiteSettings.chipFeeMode).toLowerCase() ===
      "absorbed";
  if (
    chipAbsorbed &&
    !isCartModeEnabled.value &&
    extraPaxCost.value === 0 &&
    addonsTotal.value === 0 &&
    selectedSlot.value?.price != null &&
    selectedSlot.value.price === base + 100
  ) {
    sessionPrice = base;
  }

  // Add extras and addons on top of the (possibly modified) session price
  return sessionPrice + extraPaxCost.value + addonsTotal.value;
});

/** Single mode: total for one or more slots, respecting addonsApplyTo (first slot only vs all). */
const effectiveSingleModeTotal = computed(() => {
  if (isCartModeEnabled.value) return 0;

  if (isPackageMode.value && activePackage.value) {
    const draft = buildCurrentPackageDraft();
    const sessions = allSessionsIncludingCurrent(draft);
    return packagePayableTotal(sessions);
  }

  const slotCount = isMultipleSlotEnabled.value
    ? confirmedSlots.value.length > 0
      ? confirmedSlots.value.length
      : selectedSlots.value.length > 0
        ? selectedSlots.value.length
        : 1
    : 1;
  if (slotCount <= 1) return currentItemTotal.value;
  if (addonsApplyTo.value === "firstOnly") {
    return (
      (currentItemTotal.value - addonsTotal.value) * slotCount +
      addonsTotal.value
    );
  }
  return currentItemTotal.value * slotCount;
});

// Cart totals (for cart mode)
const cartTotal = computed(() => {
  if (!cart.value || !Array.isArray(cart.value)) return 0;
  return cart.value.reduce((sum, item) => sum + item.total, 0);
});

const cartItemCount = computed(() => {
  if (!cart.value || !Array.isArray(cart.value)) return 0;
  return cart.value.length;
});

const discountAmount = computed(() => {
  if (!validatedCoupon.value) return 0;

  let targetTotal = 0;

  if (isCartModeEnabled.value) {
    if (cart.value.length === 0) return 0;
    targetTotal = cart.value.reduce((sum, item) => sum + item.total, 0);
  } else {
    targetTotal = effectiveSingleModeTotal.value;
  }

  // Min spend check (on full cart or single total)
  if (
    validatedCoupon.value.min_spend &&
    targetTotal < validatedCoupon.value.min_spend
  ) {
    return 0;
  }

  // Partial apply: use backend-computed total discount for eligible items only
  if (
    validatedCoupon.value.eligible_indices != null &&
    validatedCoupon.value.eligible_indices.length > 0 &&
    validatedCoupon.value.discount_amount != null
  ) {
    return validatedCoupon.value.discount_amount;
  }

  // Full apply: compute discount on target total (rounded to integer sen to match backend)
  let discount = 0;
  if (validatedCoupon.value.type === "percentage") {
    discount = Math.round(targetTotal * (validatedCoupon.value.value / 100));
  } else {
    discount = validatedCoupon.value.value;
  }
  return Math.min(discount, targetTotal);
});

// Grand total (conditional based on mode)
const grandTotal = computed(() => {
  let total = 0;
  if (isCartModeEnabled.value) {
    // In cart mode: use cartTotal if items exist, otherwise use currentItemTotal (for steps 1-3)
    total = cart.value.length > 0 ? cartTotal.value : currentItemTotal.value;
  } else {
    // Single mode: one slot or multi-slot (respects addonsApplyTo for addons)
    total = effectiveSingleModeTotal.value;
  }
  return Math.max(0, total - discountAmount.value);
});

/** Subtotal before any discount (for transparent summary breakdown). */
const subtotalBeforeDiscount = computed(() => {
  if (isCartModeEnabled.value && cart.value.length > 0) {
    return cartTotal.value;
  }
  return effectiveSingleModeTotal.value;
});

const packageSummarySessions = computed(() => {
  if (!isPackageMode.value) return [];
  if (currentStep.value > 3 && completedSessions.value.length > 0) {
    return [...completedSessions.value].sort((a, b) => a.sequence - b.sequence);
  }
  return allSessionsIncludingCurrent(buildCurrentPackageDraft());
});

type CartDisplayGroup =
  | {
      type: "package";
      key: string;
      packageId: string;
      bookingGroupId: string;
      name: string;
      cover: string;
      basePrice: number;
      basePax: number;
      extraPaxPrice: number;
      paxCount: number;
      items: BookingCartItem[];
      indices: number[];
      total: number;
    }
  | {
      type: "session";
      key: string;
      item: BookingCartItem;
      index: number;
    };

/** Cart / summary rows: one card per package group, not per theme. */
const cartDisplayGroups = computed((): CartDisplayGroup[] => {
  const groups: CartDisplayGroup[] = [];
  const seenPackageGroups = new Set<string>();

  cart.value.forEach((item, index) => {
    if (item.packageId && item.bookingGroupId) {
      const key = `${item.packageId}:${item.bookingGroupId}`;
      if (seenPackageGroups.has(key)) return;
      seenPackageGroups.add(key);

      const members = cart.value
        .map((it, i) => ({ it, i }))
        .filter(
          ({ it }) =>
            it.packageId === item.packageId &&
            it.bookingGroupId === item.bookingGroupId,
        )
        .sort(
          (a, b) => (a.it.packageSequence ?? 0) - (b.it.packageSequence ?? 0),
        );

      const pkg = studioStore.packages.find((p) => p.id === item.packageId);
      const total = members.reduce((sum, m) => sum + m.it.total, 0);
      groups.push({
        type: "package",
        key,
        packageId: item.packageId,
        bookingGroupId: item.bookingGroupId,
        name: pkg?.name || t("packages"),
        cover:
          pkg?.images?.[0] || members[0]?.it.theme.images?.[0] || "",
        basePrice: pkg?.basePrice ?? total,
        basePax: pkg?.basePax ?? members[0]?.it.theme.base_pax ?? 1,
        extraPaxPrice:
          pkg?.extraPaxPrice ?? members[0]?.it.theme.extra_pax_price ?? 0,
        paxCount: members[0]?.it.pax ?? pkg?.basePax ?? 1,
        items: members.map((m) => m.it),
        indices: members.map((m) => m.i),
        total,
      });
      return;
    }

    groups.push({
      type: "session",
      key: item.id,
      item,
      index,
    });
  });

  return groups;
});

async function removePackageGroupFromCart(bookingGroupId: string) {
  const indices = cart.value
    .map((item, i) => (item.bookingGroupId === bookingGroupId ? i : -1))
    .filter((i) => i >= 0)
    .sort((a, b) => b - a);
  for (const index of indices) {
    await removeCartItem(index);
  }
}

const packageCoverImage = computed(() => {
  if (!activePackage.value) return "";
  return (
    activePackage.value.images?.[0] ||
    packageSummarySessions.value[0]?.theme.images?.[0] ||
    ""
  );
});

function sessionExtraPaxCost(session: PackageSessionDraft) {
  if (session.sequence !== 1) return 0;
  if (activePackage.value) {
    const extra = Math.max(0, session.pax - (activePackage.value.basePax || 0));
    return extra * (activePackage.value.extraPaxPrice || 0);
  }
  const extra = Math.max(0, session.pax - (session.theme.base_pax || 0));
  return extra * (session.theme.extra_pax_price || 0);
}

function sessionAddonLines(session: PackageSessionDraft) {
  return Object.entries(session.addons)
    .filter(([, qty]) => qty > 0)
    .map(([id, qty]) => {
      const addon = studioStore.addons.find((a) => a.id === id);
      return {
        id,
        name: addon?.name || id,
        qty,
        total: (addon?.price || 0) * qty,
      };
    });
}

const packageSummaryPax = computed(() => {
  return (
    packageSummarySessions.value[0]?.pax || activePackage.value?.basePax || 1
  );
});

const packageSummaryExtraPaxCount = computed(() => {
  if (!activePackage.value) return 0;
  return Math.max(0, packageSummaryPax.value - (activePackage.value.basePax || 0));
});

const packageSummaryExtraPaxCost = computed(() => {
  if (!activePackage.value) return 0;
  return packageSummaryExtraPaxCount.value * (activePackage.value.extraPaxPrice || 0);
});

const packageSummaryAddonLines = computed(() => {
  const primary = packageSummarySessions.value[0];
  return primary ? sessionAddonLines(primary) : [];
});

function cartGroupDiscount(group: Extract<CartDisplayGroup, { type: "package" }>) {
  if (!validatedCoupon.value) return 0;
  return group.indices.reduce(
    (sum, idx) =>
      isCartItemEligibleForCoupon(idx) ? sum + getCartItemDiscount(idx) : sum,
    0,
  );
}

function cartGroupExtraPaxCount(
  group: Extract<CartDisplayGroup, { type: "package" }>,
) {
  return Math.max(0, group.paxCount - (group.basePax || 0));
}

function cartGroupExtraPaxCost(
  group: Extract<CartDisplayGroup, { type: "package" }>,
) {
  return cartGroupExtraPaxCount(group) * (group.extraPaxPrice || 0);
}

function cartGroupAddonLines(group: Extract<CartDisplayGroup, { type: "package" }>) {
  const primary = group.items[0];
  if (!primary) return [];
  return Object.entries(primary.addons)
    .filter(([, qty]) => qty > 0)
    .map(([id, qty]) => {
      const addon = studioStore.addons.find((a) => a.id === id);
      return {
        id,
        name: addon?.name || id,
        qty,
        total: (addon?.price || 0) * qty,
      };
    });
}

/** Single mode: number of sessions when multi-slot (0 if not multi-slot). */
const singleModeSlotCount = computed(() => {
  if (isCartModeEnabled.value || !isMultipleSlotEnabled.value) return 0;
  return confirmedSlots.value.length > 0
    ? confirmedSlots.value.length
    : selectedSlots.value.length > 0
      ? selectedSlots.value.length
      : 0;
});

/** Single mode multi-slot: amount per session when addons apply to all. */
const singleModePerSessionAmount = computed(() => currentItemTotal.value);

/** Single mode multi-slot, addons first-only: amount for one session without addons. */
const singleModeSessionWithoutAddons = computed(
  () => currentItemTotal.value - addonsTotal.value,
);

const isSummaryStep = computed(() => {
  if (isCartModeEnabled.value) {
    return currentStep.value === 7;
  }
  return currentStep.value === 6;
});

const totalSteps = computed(() => steps.value.length);

const dockTotal = computed(() =>
  isSummaryStep.value ? amountToPayNow.value : grandTotal.value || 0,
);

const dockAmountPulse = ref(false);
let dockPulseTimer: ReturnType<typeof setTimeout> | null = null;

watch(dockTotal, (next, prev) => {
  if (next <= 0 || next === prev) return;
  dockAmountPulse.value = false;
  void nextTick(() => {
    dockAmountPulse.value = true;
    if (dockPulseTimer) clearTimeout(dockPulseTimer);
    dockPulseTimer = setTimeout(() => {
      dockAmountPulse.value = false;
    }, 420);
  });
});

onUnmounted(() => {
  if (dockPulseTimer) clearTimeout(dockPulseTimer);
});

const SCARCITY_SLOT_THRESHOLD = 5;

const studioPaymentMode = computed((): "full" | "deposit" | "both" => {
  const fromWebsite = studioStore.websiteSettings?.paymentType;
  const fromStudio = studioStore.studio?.settings.payment_type;
  const mode = (fromWebsite || fromStudio || "deposit") as string;
  if (mode === "full" || mode === "deposit" || mode === "both") return mode;
  return "deposit";
});

const customerPaymentChoice = ref<"full" | "deposit">("deposit");

const allowsCustomerPaymentChoice = computed(
  () => studioPaymentMode.value === "both",
);

const effectivePaymentType = computed((): "full" | "deposit" => {
  if (studioPaymentMode.value === "both") {
    return customerPaymentChoice.value;
  }
  return studioPaymentMode.value === "deposit" ? "deposit" : "full";
});

function scarcityCountLabel(count: number | undefined) {
  if (count == null || count <= 0 || count > SCARCITY_SLOT_THRESHOLD) {
    return null;
  }
  return t("slotsLeftOnDay", { count });
}

const selectedDateScarcityLabel = computed(() =>
  scarcityCountLabel(selectedDateInfo.value?.slotsAvailable),
);

const availableTimeSlotsOnSelectedDay = computed(() => {
  const slots = isContinuousPackage.value
    ? continuousTimingOptions.value
    : timeSlots.value;
  return slots.filter((slot) => slot.available !== false).length;
});

const selectedDayTimeScarcityLabel = computed(() => {
  if (!selectedDate.value) return null;
  return scarcityCountLabel(availableTimeSlotsOnSelectedDay.value);
});

const depositPercentage = computed(() => {
  // For cart mode, use studio settings percentage
  if (isCartModeEnabled.value && cart.value.length > 0) {
    return studioStore.studio?.settings.deposit_percentage || 50;
  }

  // Calculate percentage for display based on theme's deposit amount
  if (!selectedTheme.value || !grandTotal.value) return 50;

  // If theme has a deposit_amount, calculate percentage from that
  if (
    selectedTheme.value.deposit_amount !== null &&
    selectedTheme.value.deposit_amount !== undefined
  ) {
    return Math.round(
      (selectedTheme.value.deposit_amount / grandTotal.value) * 100,
    );
  }

  return studioStore.studio?.settings.deposit_percentage || 50;
});

// Single item deposit amount (scales with multi-slot count; respects addonsApplyTo)
const singleItemDepositAmount = computed(() => {
  if (isPackageMode.value && activePackage.value) {
    const draft = buildCurrentPackageDraft();
    const sessions = allSessionsIncludingCurrent(draft);
    return packageDepositPayNow(
      sessions.map((s) => ({
        sequence: s.sequence,
        extrasTotal: s.extrasTotal,
      })),
    );
  }

  if (!selectedTheme.value) return 0;

  const slotCount = isMultipleSlotEnabled.value
    ? confirmedSlots.value.length > 0
      ? confirmedSlots.value.length
      : selectedSlots.value.length > 0
        ? selectedSlots.value.length
        : 1
    : 1;

  // Use theme's deposit_amount if available (fixed deposit in sen)
  if (
    selectedTheme.value.deposit_amount !== null &&
    selectedTheme.value.deposit_amount !== undefined
  ) {
    return selectedTheme.value.deposit_amount * slotCount;
  }

  // Fallback when theme deposit_amount is null: match backend (100% of item subtotal)
  if (!effectiveSingleModeTotal.value) return 0;
  return effectiveSingleModeTotal.value;
});

// Per-item deposit (raw) for cart - so we can show breakdown
const cartDepositPerItem = computed(() => {
  if (!isCartModeEnabled.value || cart.value.length === 0) return [];
  return cart.value.map((item) => {
    if (
      item.theme.deposit_amount != null &&
      item.theme.deposit_amount !== undefined
    ) {
      return item.theme.deposit_amount;
    }
    return item.total;
  });
});

/** Package deposit: package deposit only (extras on seq 1 sit in balance, like normal). */
function packageDepositPayNow(_sessions: {
  sequence: number;
  extrasTotal: number;
}[]): number {
  if (!activePackage.value) return 0;
  return activePackage.value.depositAmount != null
    ? activePackage.value.depositAmount
    : Math.max(
        0,
        activePackage.value.basePrice + packageSpecialPricingApplied.value,
      );
}

function isPurePackageCartItems(
  items: { packageId?: string; bookingGroupId?: string }[],
): boolean {
  if (items.length === 0) return false;
  const packageCartId = items[0]?.packageId;
  const packageGroupId = items[0]?.bookingGroupId;
  return !!(
    packageCartId &&
    packageGroupId &&
    items.every(
      (item) =>
        item.packageId === packageCartId &&
        item.bookingGroupId === packageGroupId,
    )
  );
}

// Cart total deposit amount (sum of RAW deposits for all cart items - discount from balance first)
const cartDepositTotal = computed(() => {
  if (!isCartModeEnabled.value || cart.value.length === 0) return 0;
  if (isPurePackageCartItems(cart.value)) {
    const pkgId = cart.value[0]?.packageId;
    const pkg =
      studioStore.packages.find((p) => p.id === pkgId) || activePackage.value;
    if (pkg) {
      if (pkg.depositAmount != null) return pkg.depositAmount;
      const seq1Special =
        cart.value.find((i) => i.packageSequence === 1)?.specialPricing
          ?.amount ?? 0;
      return Math.max(0, pkg.basePrice + seq1Special);
    }
  }
  return cartDepositPerItem.value.reduce((sum, d) => sum + d, 0);
});

// Per-slot deposit (raw) for single mode multi-slot - so we can show breakdown
const singleModeDepositPerSlot = computed(() => {
  if (!selectedTheme.value) return [];
  const theme = selectedTheme.value;
  const slotCount = isMultipleSlotEnabled.value
    ? confirmedSlots.value.length > 0
      ? confirmedSlots.value.length
      : selectedSlots.value.length > 0
        ? selectedSlots.value.length
        : 1
    : 1;
  if (slotCount <= 0) return [];
  if (theme.deposit_amount != null && theme.deposit_amount !== undefined) {
    return Array.from({ length: slotCount }, () => theme.deposit_amount!);
  }
  const totalDeposit = singleItemDepositAmount.value;
  const perSlot = Math.round(totalDeposit / slotCount);
  const remainder = totalDeposit - perSlot * slotCount;
  return Array.from({ length: slotCount }, (_, i) =>
    i < remainder ? perSlot + 1 : perSlot,
  );
});

// Combined deposit amount (works for both single and cart modes) - before discount
const depositAmount = computed(() => {
  if (isCartModeEnabled.value && cart.value.length > 0) {
    return cartDepositTotal.value;
  }
  return singleItemDepositAmount.value;
});

// Check if a cart item index is eligible for coupon discount (partial apply)
const isCartItemEligibleForCoupon = (index: number): boolean => {
  if (!validatedCoupon.value) return false;
  const eligibleIndices = validatedCoupon.value.eligible_indices;
  if (eligibleIndices == null || eligibleIndices.length === 0) {
    // No partial apply: all items eligible
    return true;
  }
  return eligibleIndices.includes(index);
};

// Check if a slot index (single mode multi-slot) is eligible for coupon discount
const isSlotEligibleForCoupon = (index: number): boolean => {
  if (!validatedCoupon.value) return false;
  const eligibleIndices = validatedCoupon.value.eligible_indices;
  if (eligibleIndices == null || eligibleIndices.length === 0) {
    // No partial apply: all slots eligible
    return true;
  }
  return eligibleIndices.includes(index);
};

// Calculate discount for a cart item (for display)
const getCartItemDiscount = (index: number): number => {
  if (!validatedCoupon.value || !isCartItemEligibleForCoupon(index)) return 0;

  const cartTotalAmount = cart.value.reduce((sum, item) => sum + item.total, 0);
  if (
    validatedCoupon.value.min_spend &&
    cartTotalAmount < validatedCoupon.value.min_spend
  ) {
    return 0; // Min spend not met
  }

  const eligibleIndices = validatedCoupon.value.eligible_indices;
  const eligibleSubtotal = validatedCoupon.value.eligible_subtotal;
  const totalDiscount = validatedCoupon.value.discount_amount ?? 0;

  if (
    eligibleIndices != null &&
    eligibleIndices.length > 0 &&
    eligibleSubtotal != null &&
    eligibleSubtotal > 0 &&
    totalDiscount > 0
  ) {
    const itemTotal = cart.value[index]?.total ?? 0;
    const pos = eligibleIndices.indexOf(index);
    if (pos === eligibleIndices.length - 1) {
      // Last eligible item gets remainder
      let assigned = 0;
      for (let i = 0; i < eligibleIndices.length - 1; i++) {
        const sub = cart.value[eligibleIndices[i]]?.total ?? 0;
        assigned += Math.round((totalDiscount * sub) / eligibleSubtotal);
      }
      return Math.max(0, totalDiscount - assigned);
    }
    const proportion = itemTotal / eligibleSubtotal;
    return Math.round(totalDiscount * proportion);
  }

  // Fallback: distribute proportionally across full cart
  const itemTotal = cart.value[index]?.total ?? 0;
  const proportion = itemTotal / cartTotalAmount;
  let discount = 0;
  if (validatedCoupon.value.type === "percentage") {
    discount = Math.round(
      cartTotalAmount * (validatedCoupon.value.value / 100),
    );
  } else {
    discount = validatedCoupon.value.value;
  }
  discount = Math.min(discount, cartTotalAmount);
  return Math.round(discount * proportion);
};

// Calculate the original balance (total - deposit) before any discount
const originalBalance = computed(() => {
  let total = 0;
  if (isCartModeEnabled.value && cart.value.length > 0) {
    total = cartTotal.value;
  } else {
    total = effectiveSingleModeTotal.value;
  }
  return total - depositAmount.value;
});

// Discount is applied to BALANCE first, then to deposit.
// Amount of discount that applies to balance (capped by balance).
// Note: originalBalance can be negative if deposit > total, so we clamp it to 0
const discountAppliedToBalance = computed(() => {
  const balance = Math.max(0, originalBalance.value);
  return Math.min(discountAmount.value, balance);
});

// Remaining discount after balance is zeroed (applied to deposit).
// Use clamped balance to prevent negative balance from inflating the remaining discount
const remainingDiscountAfterBalance = computed(() => {
  const balance = Math.max(0, originalBalance.value);
  return Math.max(0, discountAmount.value - balance);
});

// Effective balance - discount applied to balance first
// Example: Total RM150, Deposit RM50, Balance RM100, Coupon RM30 → Balance RM70
const effectiveBalance = computed(() => {
  const balance = Math.max(0, originalBalance.value);
  return Math.max(0, balance - discountAppliedToBalance.value);
});

// Effective deposit amount - remaining discount (after balance) applied to deposit
// Example: Total RM150, Deposit RM50, Balance RM100, Coupon RM120 → Balance RM0, Deposit RM30
const effectiveDepositAmount = computed(() => {
  return Math.max(0, depositAmount.value - remainingDiscountAfterBalance.value);
});

const paymentAmount = computed(() => {
  if (effectivePaymentType.value === "full") {
    // For full payment, amount to pay is always the discounted grand total.
    // Do not use deposit/balance split (theme deposit_amount is only for deposit mode).
    return grandTotal.value;
  }
  // For deposit payment, only pay the effective deposit (after discount applied)
  return effectiveDepositAmount.value;
});

/** Only add RM1 CHIP fee when backend explicitly returns chipFeeMode 'on_top'. When 'absorbed' or undefined, no fee. */
const chipFeeToAdd = computed(() => {
  const mode = studioStore.websiteSettings?.chipFeeMode;
  if (mode == null || String(mode).toLowerCase() !== "on_top") return 0;
  const amount =
    effectivePaymentType.value === "deposit"
      ? effectiveDepositAmount.value
      : effectiveDepositAmount.value + effectiveBalance.value;
  return amount > 0 ? 100 : 0;
});

/** Amount to pay now (payment amount + CHIP fee when on_top). Single source of truth for summary and pay button. */
const amountToPayNow = computed(() => paymentAmount.value + chipFeeToAdd.value);

// Explains how deposit was calculated (for display under "Deposit (pay now)")
const depositExplanation = computed(() => {
  const pct = studioStore.studio?.settings.deposit_percentage ?? 50;
  if (isCartModeEnabled.value && cart.value.length > 0) {
    const hasFixed = cart.value.some(
      (item) =>
        item.theme.deposit_amount != null &&
        item.theme.deposit_amount !== undefined,
    );
    if (hasFixed) {
      return { key: "depositSumPerSession" as const, params: {} };
    }
    return {
      key: "depositPercentOfTotal" as const,
      params: { percentage: pct },
    };
  }
  // Single mode
  if (!selectedTheme.value)
    return {
      key: "depositPercentOfTotal" as const,
      params: { percentage: pct },
    };
  const theme = selectedTheme.value;
  const slotCount = isMultipleSlotEnabled.value
    ? confirmedSlots.value.length > 0
      ? confirmedSlots.value.length
      : selectedSlots.value.length > 0
        ? selectedSlots.value.length
        : 1
    : 1;
  if (theme.deposit_amount != null && theme.deposit_amount !== undefined) {
    return {
      key:
        slotCount === 1
          ? ("depositFixedPerSession" as const)
          : ("depositFixedPerSessions" as const),
      params: {
        amount: formatPriceWhole(theme.deposit_amount),
        count: slotCount,
      },
    };
  }
  return {
    key: "depositPercentOfTotal" as const,
    params: { percentage: depositPercentage.value },
  };
});

const selectedDateInfo = computed(() => {
  if (!selectedDate.value) return null;
  return dates.value.find((d: any) => d.date === selectedDate.value);
});

const isSpecialDateSelected = computed(() => {
  if (isPackageMode.value && !activePackage.value?.applySpecialPricing) {
    return false;
  }
  return selectedDateInfo.value?.isSpecial || false;
});

const isBlackoutDateSelected = computed(() => {
  return selectedDateInfo.value?.isBlackout || false;
});

// Get all pricing rules for the selected date (if any)
const selectedDatePricingRules = computed(() => {
  if (!selectedDate.value) return [];
  const dateStr = selectedDate.value;

  return pricingRules.value.filter((rule) => {
    return dateStr >= rule.date_range_start && dateStr <= rule.date_range_end;
  });
});

// Get unique pricing information from time slots for the selected date
const datePricingInfo = computed(() => {
  if (!selectedDate.value || !timeSlots.value.length || !selectedTheme.value)
    return null;

  const basePrice = selectedTheme.value.base_price;

  // Group slots by pricing label and price
  const pricingMap = new Map<
    string,
    {
      label: string;
      slots: Array<{
        start: string;
        end: string;
        price: number;
        displayStart?: string;
        displayEnd?: string;
      }>;
      minPrice: number;
      maxPrice: number;
      basePrice: number;
    }
  >();

  timeSlots.value.forEach((slot) => {
    if (
      slot.isSpecialPricing &&
      slot.specialPricingLabel &&
      slot.originalSlot &&
      slot.originalSlot.start &&
      slot.originalSlot.end &&
      typeof slot.price === "number"
    ) {
      const label = slot.specialPricingLabel;
      if (!pricingMap.has(label)) {
        pricingMap.set(label, {
          label,
          slots: [],
          minPrice: Infinity,
          maxPrice: -Infinity,
          basePrice,
        });
      }
      const info = pricingMap.get(label)!;
      const slotPrice = slot.price;
      // Use original 24-hour format times for proper sorting
      const originalStart = slot.originalSlot?.start || slot.start;
      const originalEnd = slot.originalSlot?.end || slot.end;
      info.slots.push({
        start: originalStart, // Use 24-hour format for sorting
        end: originalEnd, // Use 24-hour format for sorting
        price: slotPrice,
        displayStart: slot.start, // Keep formatted version for display
        displayEnd: slot.end, // Keep formatted version for display
      });
      info.minPrice = Math.min(info.minPrice, slotPrice);
      info.maxPrice = Math.max(info.maxPrice, slotPrice);
    }
  });

  // Convert to array and calculate differences
  return Array.from(pricingMap.values())
    .filter((info) => info.slots.length > 0)
    .map((info) => {
      const minDiff = info.minPrice - basePrice;
      const maxDiff = info.maxPrice - basePrice;

      // Sort slots by start time (using 24-hour format for proper sorting)
      // Need to find the latest end time across all slots, not just the last one in sorted order
      const sortedSlots = [...info.slots].sort((a, b) =>
        a.start.localeCompare(b.start),
      );

      // Find overall time range (earliest start to latest end)
      // Use display format for showing to user
      const earliestStart =
        sortedSlots[0]?.displayStart || sortedSlots[0]?.start || "";

      // Find the latest end time by comparing all end times (in 24-hour format)
      const latestEndSlot = [...info.slots].sort((a, b) => {
        // Compare end times in 24-hour format for proper sorting
        return a.end.localeCompare(b.end);
      })[info.slots.length - 1];
      const latestEnd = latestEndSlot?.displayEnd || latestEndSlot?.end || "";

      // Check if this pricing rule applies to all time slots
      // If all available slots have this special pricing, it means the rule applies to all slots (no time restriction)
      const totalAvailableSlots = timeSlots.value.length;
      const appliesToAllSlots = info.slots.length === totalAvailableSlots;

      return {
        ...info,
        minDiff,
        maxDiff,
        hasTimeRange: info.slots.length > 0 && !appliesToAllSlots, // Only show time range if it doesn't apply to all slots
        earliestStart,
        latestEnd,
        totalSlots: info.slots.length,
        appliesToAllSlots,
      };
    });
});

// Helper to group time slots that are close together (within 30 minutes gap)
function groupTimeSlots(
  slots: Array<{
    start: string;
    end: string;
    price: number;
    displayStart?: string;
    displayEnd?: string;
  }>,
): Array<{ start: string; end: string; price: number }> {
  if (slots.length === 0) return [];

  const groups: Array<{ start: string; end: string; price: number }> = [];
  let currentGroup: { start: string; end: string; price: number } | null = null;

  for (const slot of slots) {
    if (!currentGroup) {
      // Start a new group - use display format if available
      currentGroup = {
        start: slot.displayStart || slot.start,
        end: slot.displayEnd || slot.end,
        price: slot.price,
      };
    } else {
      // Check if this slot is close to the current group (within 30 minutes)
      // Use original 24-hour format for time calculations
      const currentEndMinutes = timeToMinutes(slot.end); // Use original end time for calculation
      const slotStartMinutes = timeToMinutes(slot.start); // Use original start time for calculation
      const gap = slotStartMinutes - currentEndMinutes;

      // If same price and gap is <= 30 minutes, extend the group
      if (slot.price === currentGroup.price && gap <= 30 && gap >= 0) {
        currentGroup.end = slot.displayEnd || slot.end;
      } else {
        // Save current group and start a new one
        groups.push(currentGroup);
        currentGroup = {
          start: slot.displayStart || slot.start,
          end: slot.displayEnd || slot.end,
          price: slot.price,
        };
      }
    }
  }

  // Don't forget the last group
  if (currentGroup) {
    groups.push(currentGroup);
  }

  return groups;
}

// Format the surcharge/discount message for display
const specialPricingMessage = computed(() => {
  if (!selectedSlot.value?.isSpecialPricing || !selectedTheme.value)
    return null;

  const slotPrice = selectedSlot.value.price;
  const basePrice = selectedTheme.value.base_price;
  const difference = slotPrice - basePrice;

  if (difference === 0) return null;

  if (difference > 0) {
    return t("specialPriceSurcharge") || "Special Price Surcharge";
  } else {
    return t("specialPriceDiscount") || "Special Price Discount";
  }
});

// Calculate the special pricing amount (surcharge/discount)
const specialPricingAmount = computed(() => {
  if (!selectedSlot.value?.isSpecialPricing || !selectedTheme.value) return 0;

  const slotPrice = selectedSlot.value.price;
  const basePrice = selectedTheme.value.base_price;

  return slotPrice - basePrice; // Returns the surcharge/discount amount in sen
});

/** Clear special-date callout lines for the special rate banner */
const specialDateCalloutLines = computed(() => {
  if (!isSpecialDateSelected.value || !selectedTheme.value) return [];

  const basePrice = selectedTheme.value.base_price;
  const lines: Array<{
    label: string;
    priceText?: string;
    diffText?: string;
    detail?: string;
    isDiscount?: boolean;
  }> = [];

  if (isPackageMode.value && activePackage.value?.applySpecialPricing) {
    if (packageSpecialPricingApplied.value !== 0) {
      const effectivePackageTotal = Math.max(
        0,
        activePackage.value.basePrice + packageSpecialPricingApplied.value,
      );
      const isDiscount = packageSpecialPricingApplied.value < 0;
      const amt = `${isDiscount ? "-" : "+"}RM${formatPriceWhole(
        Math.abs(packageSpecialPricingApplied.value),
      )}`;
      lines.push({
        label: packageSpecialPricingLabel.value || t("specialDatePricing"),
        priceText: `RM${formatPriceWhole(effectivePackageTotal)}`,
        diffText: amt,
        detail: isDiscount
          ? t("specialPriceDiscount")
          : t("specialPriceSurcharge"),
        isDiscount,
      });
      return lines;
    }

    if (datePricingInfo.value?.length) {
      for (const info of datePricingInfo.value) {
        const hasDiff = info.minDiff !== 0 || info.maxDiff !== 0;
        const isDiscount = info.minDiff < 0 && info.maxDiff <= 0;
        let diffText: string | undefined;
        let detail: string | undefined;
        if (hasDiff) {
          const same = info.minDiff === info.maxDiff;
          diffText = same
            ? `${info.minDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.minDiff))}`
            : `${info.minDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.minDiff))} - ${info.maxDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.maxDiff))}`;
          detail =
            info.minDiff > 0
              ? t("specialPriceSurcharge")
              : t("specialPriceDiscount");
        }
        lines.push({
          label: info.label || t("specialDatePricing"),
          diffText,
          detail,
          isDiscount,
        });
      }
      return lines;
    }
  }

  if (datePricingInfo.value?.length) {
    for (const info of datePricingInfo.value) {
      const priceText =
        info.minPrice === info.maxPrice
          ? `RM${formatPriceWhole(info.minPrice)}`
          : `RM${formatPriceWhole(info.minPrice)} - RM${formatPriceWhole(info.maxPrice)}`;

      const hasDiff = info.minDiff !== 0 || info.maxDiff !== 0;
      const isDiscount = info.minDiff < 0 && info.maxDiff <= 0;
      let diffText: string | undefined;
      let detail: string | undefined;
      if (hasDiff) {
        const same = info.minDiff === info.maxDiff;
        diffText = same
          ? `${info.minDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.minDiff))}`
          : `${info.minDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.minDiff))} - ${info.maxDiff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(info.maxDiff))}`;
        detail =
          info.minDiff > 0
            ? t("specialPriceSurcharge")
            : t("specialPriceDiscount");
      }

      lines.push({
        label: info.label || t("specialDatePricing"),
        priceText,
        diffText,
        detail,
        isDiscount,
      });
    }
    return lines;
  }

  if (specialPricingMessage.value && specialPricingAmount.value !== 0) {
    const isDiscount = specialPricingAmount.value < 0;
    lines.push({
      label: specialPricingMessage.value,
      diffText: `${isDiscount ? "-" : "+"}RM${formatPriceWhole(
        Math.abs(specialPricingAmount.value),
      )}`,
      isDiscount,
    });
    return lines;
  }

  // Rules fallback before slots load
  const rules = selectedDatePricingRules.value;
  if (rules.length > 0) {
    for (const rule of rules) {
      if (rule.rule_type === "fixed_price") {
        lines.push({
          label: rule.name || t("specialDatePricing"),
          priceText: `RM${formatPriceWhole(rule.value)}`,
        });
      } else {
        const approx = Math.round(basePrice * (1 + rule.value / 100));
        const diff = approx - basePrice;
        const isDiscount = diff < 0;
        lines.push({
          label: rule.name || t("specialDatePricing"),
          priceText: `RM${formatPriceWhole(approx)}`,
          diffText: `${diff > 0 ? "+" : "-"}RM${formatPriceWhole(Math.abs(diff))}`,
          detail:
            diff > 0 ? t("specialPriceSurcharge") : t("specialPriceDiscount"),
          isDiscount,
        });
      }
    }
    return lines;
  }

  lines.push({
    label: t("specialDatePricing"),
    priceText: `RM${formatPriceWhole(basePrice)}`,
  });
  return lines;
});
// ============================================
// Auto-Save Booking State (debounced)
// ============================================
watch(
  [
    selectedTheme,
    selectedDurationOptionId,
    selectedDate,
    selectedSlot,
    selectedSlots,
    confirmedSlot,
    confirmedSlots,
    cart,
    customerInfo,
    currentStep,
    paxCount,
    selectedAddons,
    addonsApplyTo,
    termsAccepted,
    activePackage,
    bookingGroupId,
    currentSequenceIndex,
    completedSessions,
    orderedThemeIds,
    orderConfirmed,
    selectedChain,
  ],
  () => {
    if (!studioStore.studio) return;

    const hasMeaningfulProgress =
      selectedTheme.value ||
      activePackage.value ||
      currentStep.value > 1 ||
      (cart.value && cart.value.length > 0);

    if (!hasMeaningfulProgress) {
      scheduleSave(null);
      return;
    }

    scheduleSave({
      mode: isCartModeEnabled.value ? "cart" : "single",
      sessionId: getSessionId(),
      studioSlug: studioStore.studio.slug,
      selectedTheme: selectedTheme.value,
      selectedDurationOptionId: selectedDurationOptionId.value,
      selectedDate: selectedDate.value,
      selectedSlot: selectedSlot.value,
      selectedSlots: selectedSlots.value,
      confirmedSlot: confirmedSlot.value,
      confirmedSlots: confirmedSlots.value,
      paxCount: paxCount.value,
      selectedAddons: selectedAddons.value,
      addonsApplyTo: addonsApplyTo.value,
      cartItems: cart.value,
      customerInfo: customerInfo.value,
      currentStep: currentStep.value,
      termsAccepted: termsAccepted.value,
      packageState: activePackage.value
        ? {
            packageId: activePackage.value.id,
            packageName: activePackage.value.name,
            bookingGroupId: bookingGroupId.value,
            currentSequenceIndex: currentSequenceIndex.value,
            completedSessions: completedSessions.value,
            orderedThemeIds: orderedThemeIds.value,
            orderConfirmed: orderConfirmed.value,
            selectedChain: selectedChain.value,
          }
        : null,
      savedAt: new Date().toISOString(),
    });
  },
  { deep: true },
);
</script>

<template>
  <div class="bk-page bk-page--sticky-cta-lg" :style="bookingAccentStyle">
    <!-- Booking closed gate -->
    <div
      v-if="bookingClosed"
      class="bk-shell bk-shell--wide py-24 text-center"
    >
      <AlertCircle class="w-12 h-12 mx-auto text-gray-400 mb-4" />
      <h1 class="mb-2 text-xl font-semibold text-gray-900">{{ t("bookingUnavailable") }}</h1>
      <p class="text-gray-600 mb-8">{{ t("bookingUnavailableDesc") }}</p>
      <button
        type="button"
        class="bk-cta-primary"
        @click="router.push('/')"
      >
        {{ t("backToHome") }}
      </button>
    </div>

    <!-- Content Wrapper -->
    <div
      v-else
      class="relative z-20 mx-auto flex w-full max-w-2xl flex-1 flex-col"
    >
      <!-- Header -->
      <header class="sticky top-0 z-40">
        <div class="bk-header-bar">
          <div class="flex h-14 items-center gap-3 px-4 sm:px-6">
            <button
              type="button"
              class="-ml-2 flex h-10 w-10 items-center justify-center rounded-full text-[var(--bk-text)] transition-colors hover:bg-[var(--bk-surface)]"
              :aria-label="t('back')"
              :disabled="isProcessingPayment"
              @click="prevStep"
            >
              <ArrowLeft class="h-5 w-5" />
            </button>
            <div class="min-w-0 flex-1">
              <h1 class="bk-title truncate text-base">
                {{ steps[currentStep - 1]?.title || t("booking") }}
              </h1>
            </div>
            <span
              class="shrink-0 text-xs font-medium tabular-nums text-[var(--bk-faint)]"
            >
              {{ currentStep }}/{{ totalSteps }}
            </span>
          </div>
          <div class="bk-progress-track">
            <div
              class="bk-progress-fill"
              :style="{ width: `${(currentStep / totalSteps) * 100}%` }"
            />
          </div>
        </div>

        <div
          v-if="
            currentStep > 1 &&
            currentStep <= (isCartModeEnabled ? 5 : 5) &&
            contextBanner &&
            currentStep !== (isCartModeEnabled ? 7 : 6)
          "
          class="bk-context-strip animate-fade-in"
        >
          <div class="bk-context-row">
            <div class="bk-context-media">
              <img
                v-if="contextBanner.image"
                :src="contextBanner.image"
                :alt="contextBanner.alt"
                class="h-full w-full object-cover"
              />
              <div
                v-else
                class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
              >
                <ImageIcon class="h-3.5 w-3.5" />
              </div>
            </div>

            <div class="bk-context-body">
              <div class="bk-context-heading">
                <div class="bk-context-title-row">
                  <p class="bk-context-title">{{ contextBanner.title }}</p>
                  <span
                    v-if="contextBanner.subtitle"
                    class="bk-context-mode"
                  >
                    {{ contextBanner.subtitle }}
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-2.5">
                  <span
                    v-if="contextBannerPrice != null"
                    class="bk-context-price"
                  >
                    RM{{ formatPriceWhole(contextBannerPrice) }}
                  </span>
                  <button
                    type="button"
                    class="bk-context-change"
                    @click="handleChangeTheme"
                  >
                    {{
                      isPackageMode ? t("changePackage") : t("changeTheme")
                    }}
                  </button>
                </div>
              </div>

              <div
                v-if="contextSchedule?.pills?.length"
                class="bk-context-pills"
              >
                <span class="bk-context-meta">{{ contextSchedule.date }}</span>
                <span
                  v-for="(pill, idx) in contextSchedule.pills"
                  :key="`${pill}-${idx}`"
                  class="bk-time-pill"
                >
                  {{ pill }}
                </span>
                <span
                  v-if="contextSchedule.more > 0"
                  class="bk-time-pill bk-time-pill--more"
                >
                  +{{ contextSchedule.more }}
                </span>
              </div>
              <p
                v-else-if="contextSchedule"
                class="bk-context-meta"
              >
                <span>{{ contextSchedule.date }}</span>
                <template v-if="contextSchedule.singleTime">
                  <span class="bk-context-meta-sep" aria-hidden="true">·</span>
                  <span>{{ contextSchedule.singleTime }}</span>
                </template>
              </p>
              <p
                v-else
                class="bk-context-meta bk-context-meta--faint"
              >
                {{ t("selectDateAndTime") }}
              </p>
            </div>
          </div>

          <button
            v-if="confirmedSlot && holdExpiresAt && !isCartModeEnabled"
            type="button"
            class="bk-context-hold"
            :aria-label="`${t('slotReservedFor').replace('{time}', holdCountdown || '')}. ${t('changeTime')}`"
            @click="prevStep"
          >
            <Clock class="h-3 w-3 shrink-0" />
            <span>
              {{ t("slotReservedFor").split("{time}")[0] }}
              <span class="bk-context-hold-time">{{ holdCountdown }}</span>
              {{ t("slotReservedFor").split("{time}")[1] || "" }}
              ·
              <span class="underline underline-offset-2">{{
                t("changeTime")
              }}</span>
            </span>
          </button>
        </div>
      </header>

      <!-- Payment Processing Overlay -->
      <Transition
        enter-active-class="transition duration-300 ease-out"
        enter-from-class="opacity-0"
        enter-to-class="opacity-100"
        leave-active-class="transition duration-200 ease-in"
        leave-from-class="opacity-100"
        leave-to-class="opacity-0"
      >
        <div
          v-if="isProcessingPayment"
          class="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-white/95"
          role="status"
          aria-live="polite"
        >
          <Loader2 class="h-8 w-8 animate-spin text-gray-900" />
          <div class="space-y-1 text-center">
            <p class="text-base font-medium text-gray-900">
              {{ t("processingPayment") }}
            </p>
            <p class="text-sm text-gray-500">{{ t("pleaseWait") }}</p>
          </div>
        </div>
      </Transition>

      <!-- Recovery Dialog -->

      <!-- Theme Overview (shown in steps 2-4) -->
      <main class="bk-main space-y-6 sm:space-y-8">
        <Transition
          :name="transitionName"
          mode="out-in"
          @before-enter="onStepBeforeEnter"
        >
          <!-- Step 1: Themes / Packages -->
          <div v-if="currentStep === 1" :key="1">
            <p class="mb-4 text-sm font-medium text-[var(--bk-muted)]">
              {{ t("selectThemeDescription") }}
            </p>

            <!-- Packages -->
            <div
              v-if="!loadingThemes && studioStore.packages.length > 0"
              class="mb-6 space-y-2"
            >
              <h2 class="bk-title text-sm">{{ t("packages") }}</h2>
              <ul class="bk-theme-list" role="radiogroup" :aria-label="t('packages')">
                <li
                  v-for="pkg in studioStore.packages"
                  :key="pkg.id"
                  role="radio"
                  tabindex="0"
                  :aria-checked="activePackage?.id === pkg.id"
                  class="bk-theme-row"
                  :class="{
                    'bk-theme-row--selected': activePackage?.id === pkg.id,
                  }"
                  @click="selectPackage(pkg)"
                  @keydown.enter.prevent="selectPackage(pkg)"
                  @keydown.space.prevent="selectPackage(pkg)"
                >
                  <button
                    type="button"
                    class="bk-theme-row-media bk-theme-row-media--lg"
                    :class="{ 'cursor-zoom-in': packageHasGallery(pkg) }"
                    :aria-label="pkg.name"
                    @click.stop="
                      packageHasGallery(pkg) ? openPackageGallery(pkg) : null
                    "
                  >
                    <div
                      v-if="packageMediaCovers(pkg).length >= 2"
                      class="bk-theme-row-media-split"
                    >
                      <img
                        :src="packageMediaCovers(pkg)[0]"
                        :alt="pkg.name"
                      />
                      <img
                        :src="packageMediaCovers(pkg)[1]"
                        alt=""
                      />
                    </div>
                    <img
                      v-else-if="packageMediaCovers(pkg)[0]"
                      :src="packageMediaCovers(pkg)[0]"
                      :alt="pkg.name"
                      class="h-full w-full object-cover"
                    />
                    <div
                      v-else-if="studioLogoUrl"
                      class="bk-theme-row-media-fallback"
                    >
                      <img :src="studioLogoUrl" :alt="pkg.name" />
                    </div>
                    <div
                      v-else
                      class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                    >
                      <ImageIcon class="h-5 w-5" />
                    </div>
                  </button>

                  <div class="bk-theme-row-main">
                    <div class="bk-theme-row-top">
                      <div class="bk-theme-row-copy">
                        <div class="bk-theme-row-badges">
                          <span class="bk-theme-badge">
                            {{
                              pkg.timingMode === "continuous"
                                ? t("packageContinuous")
                                : t("packageSeparated")
                            }}
                          </span>
                        </div>
                        <h3 class="bk-theme-row-title">
                          {{ pkg.name }}
                        </h3>
                      </div>
                      <div class="bk-theme-row-aside">
                        <span class="bk-theme-row-price">
                          RM{{ formatPriceWhole(pkg.basePrice) }}
                        </span>
                        <span
                          class="bk-theme-row-check"
                          :class="{
                            'bk-theme-row-check--on':
                              activePackage?.id === pkg.id,
                          }"
                          aria-hidden="true"
                        >
                          <Check
                            v-if="activePackage?.id === pkg.id"
                            class="h-3 w-3"
                          />
                        </span>
                      </div>
                    </div>

                    <p
                      v-if="pkg.descriptionShort"
                      class="bk-theme-row-desc"
                    >
                      {{ pkg.descriptionShort }}
                    </p>

                    <div class="bk-theme-row-foot">
                      <span>
                        <span class="bk-theme-row-foot-label"
                          >{{ t("packageIncludes") }}:</span
                        >
                        {{ packageIncludesLabel(pkg) }}
                      </span>
                      <template v-if="packageTotalDuration(pkg) > 0">
                        <span aria-hidden="true">·</span>
                        <span
                          >{{ packageTotalDuration(pkg) }}
                          {{ t("minutes") }}</span
                        >
                      </template>
                    </div>
                  </div>
                </li>
              </ul>

              <button
                v-if="isPackageMode && canReorderThemes && activePackage"
                type="button"
                class="mt-3 flex w-full items-center justify-between gap-3 rounded-[var(--bk-radius)] border border-[var(--bk-line)] bg-[var(--bk-surface)]/40 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bk-surface)]"
                @click="openSessionOrderDrawer"
              >
                <span class="min-w-0">
                  <span class="block text-sm font-semibold text-[var(--bk-text)]">
                    {{ t("packageReorderTitle") }}
                  </span>
                  <span class="mt-0.5 block text-xs text-[var(--bk-muted)]">
                    {{ orderedThemeIds.length }} {{ t("themesInPackage") }}
                    <template v-if="!orderConfirmed">
                      · {{ t("packageReorderHintShort") }}
                    </template>
                  </span>
                </span>
                <ChevronUp class="h-4 w-4 shrink-0 rotate-90 text-[var(--bk-faint)]" />
              </button>
            </div>

            <h2
              v-if="
                !loadingThemes &&
                showThemeCatalog &&
                studioStore.packages.length > 0
              "
              class="bk-title mb-2 text-sm"
            >
              {{ t("singleThemes") }}
            </h2>

            <!-- Loading Skeleton -->
            <ul
              v-if="loadingThemes"
              class="bk-theme-list"
            >
              <li
                v-for="i in 3"
                :key="`skeleton-${i}`"
                class="bk-theme-row animate-pulse"
              >
                <div
                  class="h-16 w-16 shrink-0 rounded-[var(--bk-radius-sm)] bg-[#efece6]"
                />
                <div class="min-w-0 flex-1 space-y-2 py-0.5">
                  <div class="h-3 w-20 rounded bg-[#efece6]" />
                  <div class="h-4 w-1/2 rounded bg-[#efece6]" />
                  <div class="h-3 w-3/4 rounded bg-[#efece6]" />
                  <div class="mt-2 h-3 w-2/3 rounded bg-[#efece6]" />
                </div>
              </li>
            </ul>

            <!-- Themes compact list -->
            <ul
              v-else-if="showThemeCatalog"
              class="bk-theme-list"
              role="radiogroup"
              :aria-label="t('selectTheme')"
            >
              <li
                v-for="theme in studioStore.themes"
                :key="theme.id"
                role="radio"
                tabindex="0"
                :aria-checked="
                  !isPackageMode && selectedTheme?.id === theme.id
                "
                class="bk-theme-row"
                :class="{
                  'bk-theme-row--selected':
                    !isPackageMode && selectedTheme?.id === theme.id,
                }"
                @click="selectTheme(theme)"
                @keydown.enter.prevent="selectTheme(theme)"
                @keydown.space.prevent="selectTheme(theme)"
              >
                <button
                  type="button"
                  class="bk-theme-row-media"
                  :class="{
                    'cursor-zoom-in': !!theme.images?.[0],
                  }"
                  :aria-label="theme.name"
                  @click.stop="
                    theme.images?.[0] ? openGallery(theme) : null
                  "
                >
                  <img
                    v-if="theme.images?.[0]"
                    :src="theme.images[0]"
                    :alt="theme.name"
                    class="h-full w-full object-cover"
                  />
                  <div
                    v-else-if="studioLogoUrl"
                    class="bk-theme-row-media-fallback"
                  >
                    <img :src="studioLogoUrl" :alt="theme.name" />
                  </div>
                  <span
                    v-else
                    class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                  >
                    <ImageIcon class="h-5 w-5" />
                  </span>
                </button>

                <div class="bk-theme-row-main">
                  <div class="bk-theme-row-top">
                    <div class="bk-theme-row-copy">
                      <div
                        v-if="theme.popular"
                        class="bk-theme-row-badges"
                      >
                        <span class="bk-theme-badge">{{ t("popular") }}</span>
                      </div>
                      <h3 class="bk-theme-row-title">
                        {{ theme.name }}
                      </h3>
                    </div>
                    <div class="bk-theme-row-aside">
                      <span class="bk-theme-row-price">
                        RM{{ formatPriceWhole(theme.base_price) }}
                      </span>
                      <span
                        class="bk-theme-row-check"
                        :class="{
                          'bk-theme-row-check--on':
                            !isPackageMode && selectedTheme?.id === theme.id,
                        }"
                        aria-hidden="true"
                      >
                        <Check
                          v-if="
                            !isPackageMode && selectedTheme?.id === theme.id
                          "
                          class="h-3 w-3"
                        />
                      </span>
                    </div>
                  </div>

                  <p
                    v-if="theme.description_short"
                    class="bk-theme-row-desc"
                  >
                    {{ theme.description_short }}
                  </p>

                  <div class="bk-theme-row-foot">
                    <span
                      >{{ theme.duration_minutes }} {{ t("minutes") }}</span
                    >
                    <span aria-hidden="true">·</span>
                    <span>{{ theme.base_pax }} {{ t("pax") }}</span>
                  </div>
                </div>
              </li>
            </ul>

            <p
              v-else-if="
                !loadingThemes &&
                !showThemeCatalog &&
                studioStore.packages.length === 0
              "
              class="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-[var(--bk-muted)]"
            >
              {{ t("selectThemeDescription") }}
            </p>
          </div>

          <!-- Step 2: Date & Time -->
          <div v-else-if="currentStep === 2" :key="2" class="space-y-8">
            <div
              v-if="
                isPackageMode &&
                !isContinuousPackage &&
                currentPackageTheme &&
                selectedTheme
              "
              class="bk-package-set-indicator"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="bk-package-set-badge">
                  {{
                    t("packageSetOf")
                      .replace("{n}", String(currentSequenceIndex + 1))
                      .replace("{m}", String(packageThemes.length))
                  }}
                </p>
                <span class="text-xs font-medium tabular-nums text-[var(--bk-muted)]">
                  {{ selectedTheme.duration_minutes }} {{ t("minutes") }}
                </span>
              </div>
              <h2 class="bk-package-set-title">
                {{ selectedTheme.name }}
              </h2>
              <p class="bk-package-set-hint">
                {{ t("packageSetScheduleHint") }}
              </p>
              <div
                v-if="packageThemes.length > 1"
                class="bk-locked-schedule-rows mt-3"
              >
                <button
                  v-for="(meta, idx) in packageThemes"
                  :key="`sep-step2-${meta.themeId}-${meta.sequence}`"
                  type="button"
                  class="bk-locked-schedule-row bk-locked-schedule-row--editable"
                  :class="
                    idx === currentSequenceIndex
                      ? 'bk-locked-schedule-row--current'
                      : completedSessions.some(
                            (s) => s.sequence === meta.sequence,
                          )
                        ? 'bk-locked-schedule-row--done'
                        : 'bk-locked-schedule-row--upcoming'
                  "
                  :disabled="!canEditPackageSet(meta.sequence)"
                  @click="editPackageSession(meta.sequence)"
                >
                  <span class="bk-locked-schedule-name">
                    {{ meta.sequence }}.
                    {{
                      resolveTheme(studioStore.themes, meta.themeId)?.name ||
                      ""
                    }}
                  </span>
                  <span
                    v-if="idx === currentSequenceIndex"
                    class="bk-locked-schedule-status"
                  >
                    {{ t("packageSetNow") }}
                  </span>
                  <span
                    v-else-if="
                      completedSessions.find(
                        (s) => s.sequence === meta.sequence,
                      )
                    "
                    class="bk-locked-schedule-time"
                  >
                    {{
                      formatDate(
                        completedSessions.find(
                          (s) => s.sequence === meta.sequence,
                        )!.date,
                      )
                    }}
                    ·
                    {{
                      formatSlotTimeRange(
                        completedSessions.find(
                          (s) => s.sequence === meta.sequence,
                        )!.slot,
                      )
                    }}
                  </span>
                </button>
              </div>
            </div>

            <section
              v-if="showDurationOptionPicker"
              class="space-y-3"
            >
              <h2 class="bk-title text-sm">
                {{ t("duration") }}
              </h2>
              <div class="bk-duration-grid">
                <button
                  v-for="opt in activeDurationOptions"
                  :key="opt.id"
                  type="button"
                  :aria-pressed="
                    selectedDurationOption?.id === opt.id ? 'true' : 'false'
                  "
                  class="bk-duration-card"
                  :class="
                    selectedDurationOption?.id === opt.id
                      ? 'bk-duration-card--selected'
                      : 'bk-duration-card--idle'
                  "
                  @click="selectDurationOption(opt.id)"
                >
                  <div class="flex items-baseline gap-2">
                    <span class="text-xs font-semibold sm:text-[13px]">
                      {{ durationOptionDisplayLabel(opt) }}
                    </span>
                    <span
                      class="text-xs font-semibold tabular-nums"
                      :class="
                        selectedDurationOption?.id === opt.id
                          ? 'text-white/90'
                          : 'text-[var(--bk-muted)]'
                      "
                    >
                      RM{{ formatPriceWhole(opt.base_price) }}
                    </span>
                  </div>
                  <p
                    v-if="
                      opt.name?.trim() ||
                      (selectedTheme?.pax_by_duration && opt.base_pax != null)
                    "
                    class="bk-duration-card-sub"
                  >
                    <template v-if="opt.name?.trim()">
                      {{ opt.duration_minutes }} {{ t("minutes") }}
                    </template>
                    <template
                      v-if="
                        opt.name?.trim() &&
                        selectedTheme?.pax_by_duration &&
                        opt.base_pax != null
                      "
                    >
                      ·
                    </template>
                    <template
                      v-if="
                        selectedTheme?.pax_by_duration && opt.base_pax != null
                      "
                    >
                      {{ opt.base_pax }} {{ t("pax") }}
                    </template>
                  </p>
                </button>
              </div>
            </section>

            <section class="space-y-4">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <h2 class="bk-title text-sm">
                      {{ t("date") }}
                    </h2>
                    <span
                      v-if="dateStripMonthLabel"
                      class="text-xs font-medium text-[var(--bk-faint)]"
                    >
                      {{ dateStripMonthLabel }}
                    </span>
                    <span
                      v-if="hasSpecialDatesInStrip"
                      class="bk-date-legend"
                    >
                      <span class="bk-date-legend-dot" aria-hidden="true" />
                      {{ t("specialRateLegend") }}
                    </span>
                  </div>
                </div>
                <div class="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    class="flex h-8 w-8 items-center justify-center rounded-full text-[var(--bk-muted)] transition-colors hover:bg-[var(--bk-surface)] hover:text-[var(--bk-text)]"
                    aria-label="Scroll dates left"
                    @click="scrollDates('left')"
                  >
                    <ChevronLeft class="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    class="flex h-8 w-8 items-center justify-center rounded-full text-[var(--bk-muted)] transition-colors hover:bg-[var(--bk-surface)] hover:text-[var(--bk-text)]"
                    aria-label="Scroll dates right"
                    @click="scrollDates('right')"
                  >
                    <ChevronRight class="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div class="bk-date-scroller-wrap">
                <div
                  ref="dateScroller"
                  class="bk-date-scroller"
                >
                  <template v-if="loadingDates">
                    <div
                      v-for="i in 7"
                      :key="`date-skeleton-${i}`"
                      class="h-16 w-12 shrink-0 animate-pulse rounded-[var(--bk-radius-sm)] bg-[var(--bk-surface)] sm:h-[4.5rem] sm:w-14"
                    />
                  </template>

                  <button
                    v-else
                    v-for="d in dates"
                    :key="d.date"
                    type="button"
                    :data-date="d.date"
                    :disabled="d.isBlackout"
                    :aria-pressed="selectedDate === d.date"
                    class="bk-date-chip"
                    :class="
                      d.isBlackout
                        ? 'bk-date-chip--disabled'
                        : selectedDate === d.date
                          ? 'bk-date-chip--selected'
                          : 'bk-date-chip--idle'
                    "
                    @click="
                      !d.isBlackout &&
                        selectDate(d.date, { scrollToTime: true })
                    "
                  >
                    <span
                      class="text-[11px] capitalize"
                      :class="
                        selectedDate === d.date
                          ? 'text-white/70'
                          : 'text-[var(--bk-muted)]'
                      "
                    >
                      {{ d.weekday }}
                    </span>
                    <span class="text-lg font-medium leading-tight tabular-nums">
                      {{ d.day }}
                    </span>
                    <span
                      class="text-[11px] capitalize"
                      :class="
                        selectedDate === d.date
                          ? 'text-white/70'
                          : 'text-[var(--bk-muted)]'
                      "
                    >
                      {{ d.month }}
                    </span>
                    <span
                      v-if="d.isSpecial && !d.isBlackout"
                      class="bk-date-dot"
                      aria-hidden="true"
                    />
                    <span
                      v-if="scarcityCountLabel(d.slotsAvailable)"
                      class="mt-0.5 text-[9px] font-medium leading-tight text-amber-700"
                      :class="
                        selectedDate === d.date ? 'text-amber-100' : ''
                      "
                    >
                      {{ scarcityCountLabel(d.slotsAvailable) }}
                    </span>
                  </button>
                </div>
              </div>

              <p
                v-if="selectedDateScarcityLabel && !isBlackoutDateSelected"
                class="text-xs font-medium text-amber-800"
              >
                {{
                  t("slotsLeftThisDay", {
                    count: selectedDateInfo?.slotsAvailable ?? 0,
                  })
                }}
              </p>

              <!-- Blackout Date Info -->
              <div
                v-if="isBlackoutDateSelected && selectedDateInfo?.blackoutReason"
                class="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-sm text-red-700"
              >
                <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
                <p>
                  <span class="font-medium">{{ t("blackoutDate") }}:</span>
                  {{ selectedDateInfo.blackoutReason }}
                </p>
              </div>

              <!-- Special Date Info -->
              <div
                v-if="isSpecialDateSelected && selectedDateInfo"
                class="bk-special-callout"
              >
                <div
                  v-for="(line, idx) in specialDateCalloutLines"
                  :key="idx"
                  class="bk-special-callout-row"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="bk-date-legend-dot" aria-hidden="true" />
                    <span class="truncate text-sm font-medium text-neutral-900">
                      {{ line.label }}
                    </span>
                  </div>
                  <div
                    v-if="line.priceText || line.diffText"
                    class="flex shrink-0 items-baseline gap-1.5 text-sm tabular-nums"
                  >
                    <span
                      v-if="line.diffText"
                      class="text-xs font-medium"
                      :class="
                        line.isDiscount ? 'text-emerald-700' : 'text-amber-700'
                      "
                    >
                      {{ line.diffText }}
                    </span>
                    <span
                      v-if="line.priceText"
                      class="font-semibold text-neutral-900"
                    >
                      {{ line.priceText }}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            <!-- Time Slots -->
            <section
              data-time-section
              class="space-y-4 transition-opacity"
              :class="{ 'pointer-events-none opacity-40': !selectedDate }"
            >
              <div class="space-y-1">
                <div class="flex items-center justify-between gap-3">
                  <h2 class="bk-title text-sm">
                    {{ t("selectTime") }}
                  </h2>
                  <span
                    v-if="selectedDate"
                    class="text-xs text-[var(--bk-muted)]"
                  >
                    {{
                      isContinuousPackage && selectedChain?.chain?.length
                        ? `${selectedChain.chain.length} ${t("slotsSelected") || "slot dipilih"}`
                        : isMultipleSlotEnabled
                          ? selectedSlots.length > 0
                            ? `${selectedSlots.length} ${t("slotsSelected") || "slot dipilih"}`
                            : t("selectSlots") || t("selectOneSlot")
                          : selectedSlot
                            ? t("oneSlotSelected")
                            : t("selectOneSlot")
                    }}
                  </span>
                </div>
                <p
                  v-if="isContinuousPackage"
                  class="text-xs leading-relaxed text-neutral-500"
                >
                  {{ t("packageContinuousTimingHint") }}
                </p>
                <p
                  v-if="selectedDayTimeScarcityLabel"
                  class="text-xs font-medium text-amber-800"
                >
                  {{
                    t("slotsLeftThisDay", {
                      count: availableTimeSlotsOnSelectedDay,
                    })
                  }}
                </p>
              </div>

              <div
                v-if="loadingSlots"
                class="grid grid-cols-3 gap-2 sm:gap-2.5"
                aria-busy="true"
                :aria-label="t('loading')"
              >
                <div
                  v-for="i in 6"
                  :key="`slot-skeleton-${i}`"
                  class="h-[3.25rem] animate-pulse rounded-[var(--bk-radius-sm)] bg-[var(--bk-surface)]"
                />
              </div>

              <div
                v-else-if="timingSlotSections.length > 0"
                class="space-y-4"
              >
                <div
                  v-for="section in timingSlotSections"
                  :key="section.key"
                  class="space-y-2"
                >
                  <p class="bk-slot-section-title">{{ section.label }}</p>
                  <div class="grid grid-cols-3 gap-2 sm:gap-2.5">
                    <button
                      v-for="slot in section.slots"
                      :key="slot.id"
                      type="button"
                      :disabled="
                        (!slot.available && !slot.entersViaFollowOn) ||
                        !!slot.isChainFollowOn
                      "
                      :title="
                        slot.isChainFollowOn
                          ? undefined
                          : slot.available || slot.entersViaFollowOn
                            ? undefined
                            : t('slotUnavailableHint')
                      "
                      :aria-label="
                        slot.available ||
                        slot.entersViaFollowOn ||
                        slot.isChainFollowOn
                          ? undefined
                          : `${slot.start}${slot.end ? ` - ${slot.end}` : ''}: ${t('slotUnavailableHint')}`
                      "
                      :aria-pressed="isTimingOptionSelected(slot)"
                      class="bk-slot-chip"
                      :class="
                        isTimingOptionSelected(slot)
                          ? 'bk-slot-chip--selected'
                          : !slot.available &&
                              !slot.entersViaFollowOn &&
                              !slot.isChainFollowOn
                            ? 'bk-slot-chip--disabled'
                            : 'bk-slot-chip--idle'
                      "
                      @click="selectSlot(slot)"
                    >
                      <template v-if="slot.isChainFollowOn && !slotChipDurationLabel(slot)">
                        <span>{{ slot.start }}</span>
                        <span v-if="slot.end" class="bk-slot-chip-sub">
                          {{ slot.end }}
                        </span>
                      </template>
                      <template v-else>
                        <span>{{ slot.start }}</span>
                        <span
                          v-if="slotChipDurationLabel(slot)"
                          class="bk-slot-chip-sub"
                        >
                          {{ slotChipDurationLabel(slot) }}
                        </span>
                      </template>
                    </button>
                  </div>
                </div>
              </div>

              <p
                v-if="
                  isContinuousPackage &&
                  packageAutoReorderNotice &&
                  selectedDate
                "
                class="rounded-[var(--bk-radius-sm)] border border-[var(--bk-border)] bg-[var(--bk-surface)] px-3 py-2 text-xs font-medium text-[var(--bk-muted)]"
              >
                {{ t("packageAutoReordered") }}
              </p>

              <div
                v-if="
                  isContinuousPackage &&
                  selectedChain &&
                  selectedChain.chain?.length
                "
                class="space-y-2 rounded-[var(--bk-radius)] border border-[var(--bk-line)] bg-[var(--bk-surface)]/40 p-3"
              >
                <p class="text-xs font-semibold text-[var(--bk-text)]">
                  {{ t("packageChainPreview") }}
                </p>
                <p
                  v-for="seg in selectedChain.chain"
                  :key="`${seg.themeId}-${seg.sequence}`"
                  class="text-xs text-[var(--bk-muted)]"
                >
                  <span class="font-medium text-[var(--bk-text)]">
                    {{ seg.sequence }}.
                    {{
                      packageThemes.find((t) => t.themeId === seg.themeId)
                        ?.name || seg.themeId
                    }}
                  </span>
                  :
                  {{ formatTimeForDisplay(seg.startTime) }} -
                  {{ formatTimeForDisplay(seg.endTime) }}
                </p>
              </div>

              <p
                v-else-if="selectedDate && !loadingSlots && timeSlots.length === 0"
                class="py-8 text-center text-sm text-[var(--bk-muted)]"
              >
                {{
                  t("noSlotsAvailable") ||
                  "Tiada slot tersedia untuk tarikh ini"
                }}
              </p>
            </section>
          </div>

          <!-- Step 3: Pax & Addons -->
          <div
            v-else-if="currentStep === 3"
            :key="isPackageMode ? `3-${currentSequenceIndex}` : 3"
            class="space-y-6"
          >
            <div
              v-if="isPackageMode && activePackage"
              class="bk-package-set-indicator"
            >
              <p class="bk-package-set-badge">
                {{ t("packagePaxTitle") }}
              </p>
              <h2 class="bk-package-set-title">
                {{ activePackage.name }}
              </h2>
              <p class="bk-package-set-hint">
                {{ t("packageSetPaxHint") }}
              </p>
            </div>

            <div
              v-if="
                isContinuousPackage &&
                selectedChain?.chain?.length &&
                selectedDate
              "
              class="bk-locked-schedule"
            >
              <p class="bk-locked-schedule-title">
                <Clock class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {{ t("packageTimeLocked") }}
              </p>
              <div class="bk-locked-schedule-rows">
                <template
                  v-for="(seg, segIdx) in selectedChain.chain"
                  :key="`locked-${seg.themeId}-${seg.sequence}`"
                >
                  <p
                    v-if="
                      segIdx > 0 &&
                      chainSegmentGapMinutes(
                        selectedChain.chain[segIdx - 1]!,
                        seg,
                      ) > 0
                    "
                    class="bk-locked-schedule-break"
                  >
                    {{
                      t("packageChainBreak").replace(
                        "{n}",
                        String(
                          chainSegmentGapMinutes(
                            selectedChain.chain[segIdx - 1]!,
                            seg,
                          ),
                        ),
                      )
                    }}
                  </p>
                  <div class="bk-locked-schedule-row bk-locked-schedule-row--done">
                    <p class="bk-locked-schedule-name">
                      {{ seg.sequence }}.
                      {{
                        packageThemes.find((th) => th.themeId === seg.themeId)
                          ?.name || seg.themeId
                      }}
                    </p>
                    <div class="flex shrink-0 items-center gap-2">
                      <p class="bk-locked-schedule-time">
                        {{ formatTimeForDisplay(seg.startTime) }} -
                        {{ formatTimeForDisplay(seg.endTime) }}
                      </p>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <!-- Multi-slot Pax/Addon Note -->
            <div
              v-if="
                isMultipleSlotEnabled &&
                (confirmedSlots.length > 1 || selectedSlots.length > 1)
              "
              class="flex items-start gap-2 rounded-lg bg-gray-50 px-3 py-2.5 text-sm text-gray-600"
            >
              <Info class="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
              <p>{{ t("multiSlotPaxAddonNote") }}</p>
            </div>

            <!-- Pax -->
            <section class="bk-pax-card">
              <div class="bk-pax-card-body">
                <div class="min-w-0">
                  <h2 class="text-base font-semibold text-neutral-900">
                    {{ t("paxCount") }}
                  </h2>
                  <p class="mt-0.5 text-sm text-neutral-500">
                    {{ t("paxAndAddonsDescription") }}
                  </p>
                  <p
                    v-if="
                      isPackageMode
                        ? activePackage?.basePax
                        : themeEffectiveBasePax
                    "
                    class="mt-1 text-xs font-medium text-neutral-400"
                  >
                    {{
                      t("paxIncludedUpTo").replace(
                        "{n}",
                        String(
                          isPackageMode
                            ? activePackage!.basePax
                            : themeEffectiveBasePax,
                        ),
                      )
                    }}
                    <template
                      v-if="
                        isPackageMode
                          ? (activePackage?.extraPaxPrice || 0) > 0 &&
                            !activePackage?.strictMaxPeople
                          : selectedTheme!.extra_pax_price > 0 &&
                            !selectedTheme!.strict_max_people
                      "
                    >
                      · +RM{{
                        formatPriceWhole(
                          isPackageMode
                            ? activePackage!.extraPaxPrice || 0
                            : selectedTheme!.extra_pax_price,
                        )
                      }}/{{ t("extraPaxLabel").toLowerCase() }}
                    </template>
                    <template v-if="paxCount >= maxPax">
                      · {{ t("maxPaxReached").replace("{n}", String(maxPax)) }}
                    </template>
                  </p>
                </div>

                <div class="bk-stepper-pill bk-stepper-pill--pax shrink-0">
                  <button
                    type="button"
                    :disabled="paxCount <= 1"
                    :aria-label="`${t('paxCount')} -1`"
                    @click="paxCount > 1 ? paxCount-- : null"
                    @dblclick.prevent
                  >
                    <Minus class="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  </button>
                  <input
                    type="number"
                    inputmode="numeric"
                    :min="1"
                    :max="maxPax"
                    :value="paxCount"
                    :aria-label="t('paxCount')"
                    class="bk-stepper-pill-input"
                    @input="onPaxInput"
                    @blur="commitPaxInput"
                    @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                  />
                  <button
                    type="button"
                    :disabled="paxCount >= maxPax"
                    :aria-label="`${t('paxCount')} +1`"
                    @click="paxCount < maxPax ? paxCount++ : null"
                    @dblclick.prevent
                  >
                    <Plus class="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  </button>
                </div>
              </div>

              <div
                v-if="extraPaxCost > 0"
                class="bk-pax-card-foot"
              >
                <span class="text-neutral-500">
                  {{
                    paxCount -
                    (isPackageMode
                      ? activePackage?.basePax || 0
                      : themeEffectiveBasePax)
                  }}
                  {{ t("extraPaxLabel") }} · RM{{
                    formatPriceWhole(
                      isPackageMode
                        ? activePackage?.extraPaxPrice || 0
                        : selectedTheme?.extra_pax_price || 0,
                    )
                  }}/pax
                </span>
                <span class="font-semibold tabular-nums text-neutral-900">
                  +RM{{ formatPriceWhole(extraPaxCost) }}
                </span>
              </div>
            </section>

            <!-- Addons -->
            <section class="space-y-3">
              <h2 class="text-base font-medium text-gray-900">
                {{ t("addOns") }}
                <span class="font-normal text-gray-400">· {{ t("optional") }}</span>
              </h2>

              <!-- Multi-slot: Addons apply to all or first slot only -->
              <div
                v-if="
                  isMultipleSlotEnabled &&
                  (confirmedSlots.length > 1 || selectedSlots.length > 1) &&
                  studioStore.addons &&
                  studioStore.addons.length > 0
                "
                class="space-y-2"
              >
                <p class="text-sm text-gray-500">
                  {{ t("addonsApplyToLabel") }}
                </p>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    v-for="option in (['all', 'firstOnly'] as const)"
                    :key="option"
                    class="flex cursor-pointer select-none items-center gap-3 rounded-lg border px-3 py-3 text-sm transition-colors"
                    :class="
                      addonsApplyTo === option
                        ? 'border-gray-900 text-gray-900'
                        : 'border-gray-200 text-gray-600 hover:border-gray-400'
                    "
                  >
                    <input
                      v-model="addonsApplyTo"
                      type="radio"
                      :value="option"
                      class="sr-only"
                    />
                    <span
                      class="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border"
                      :class="
                        addonsApplyTo === option
                          ? 'border-gray-900 bg-gray-900'
                          : 'border-gray-300'
                      "
                    >
                      <span
                        v-if="addonsApplyTo === option"
                        class="h-1.5 w-1.5 rounded-full bg-white"
                      />
                    </span>
                    {{
                      option === "all"
                        ? t("addonsApplyToAllSlots")
                        : t("addonsApplyToFirstSlotOnly")
                    }}
                  </label>
                </div>
                <p class="text-xs text-gray-500">
                  {{ t("addonsApplyToFirstSlotOnlyHint") }}
                </p>
              </div>

              <p
                v-if="!studioStore.addons || studioStore.addons.length === 0"
                class="py-6 text-center text-sm text-gray-500"
              >
                {{ t("noAddonsAvailable") }}
              </p>

              <ul
                v-else
                class="bk-addon-list"
              >
                <li
                  v-for="addon in studioStore.addons"
                  :key="addon.id"
                  class="bk-addon-card"
                  :class="{
                    'bk-addon-card--selected': !!selectedAddons[addon.id],
                  }"
                >
                  <button
                    type="button"
                    class="bk-addon-media"
                    :class="addon.image ? 'cursor-zoom-in' : 'cursor-default'"
                    :aria-label="addon.name"
                    @click.stop="addon.image ? openAddonImage(addon) : null"
                  >
                    <img
                      v-if="addon.image"
                      :src="addon.image"
                      :alt="addon.name"
                      class="h-full w-full object-cover"
                    />
                    <img
                      v-else-if="studioLogoUrl"
                      :src="studioLogoUrl"
                      :alt="addon.name"
                      class="bk-addon-media-logo"
                    />
                    <span
                      v-else
                      class="flex h-full w-full items-center justify-center text-neutral-300"
                    >
                      <ImageIcon class="h-5 w-5" />
                    </span>
                  </button>

                  <div class="min-w-0 flex-1">
                    <p class="bk-addon-title">
                      {{ addon.name }}
                    </p>
                    <p
                      v-if="addon.description"
                      class="bk-addon-desc"
                    >
                      {{ addon.description }}
                    </p>
                    <p class="bk-addon-price">
                      <template
                        v-if="
                          selectedAddons[addon.id] > 1 &&
                          addon.addon_type === 'quantity'
                        "
                      >
                        <span class="bk-addon-price-meta">
                          RM{{ formatPriceWhole(addon.price) }} ×
                          {{ selectedAddons[addon.id] }} =
                        </span>
                        RM{{
                          formatPriceWhole(
                            addon.price * selectedAddons[addon.id],
                          )
                        }}
                      </template>
                      <template v-else>
                        RM{{ formatPriceWhole(addon.price) }}
                      </template>
                    </p>
                  </div>

                  <div class="shrink-0">
                    <button
                      v-if="!selectedAddons[addon.id]"
                      type="button"
                      class="flex h-9 items-center gap-1 rounded-full border border-[#e5e0d5] px-3 text-sm font-medium text-neutral-900 transition-colors hover:border-neutral-400"
                      @click="selectedAddons[addon.id] = 1"
                    >
                      <Plus class="h-3.5 w-3.5" /> {{ t("add") }}
                    </button>

                    <button
                      v-else-if="addon.addon_type === 'single'"
                      type="button"
                      class="flex h-9 items-center gap-1 rounded-full bg-neutral-900 px-3 text-sm font-medium text-white"
                      @click="delete selectedAddons[addon.id]"
                    >
                      <Check class="h-3.5 w-3.5" /> {{ t("added") }}
                    </button>

                    <div
                      v-else
                      class="bk-stepper-pill"
                    >
                      <button
                        type="button"
                        @click="
                          selectedAddons[addon.id] > 0
                            ? selectedAddons[addon.id]--
                            : null;
                          if (selectedAddons[addon.id] === 0)
                            delete selectedAddons[addon.id];
                        "
                      >
                        <Minus class="h-3.5 w-3.5" />
                      </button>
                      <span class="bk-stepper-pill-value">
                        {{ selectedAddons[addon.id] }}
                      </span>
                      <button
                        type="button"
                        :disabled="
                          !!addon.max_quantity &&
                          addon.max_quantity > 0 &&
                          selectedAddons[addon.id] >= addon.max_quantity
                        "
                        @click="selectedAddons[addon.id]++"
                      >
                        <Plus class="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </li>
              </ul>
            </section>

          </div>

          <!-- Step 4: Conditional - Cart Review (Cart Mode) or Customer Information (Single Mode) -->
          <!-- Cart Mode: Cart Review -->
          <div
            v-else-if="currentStep === 4 && isCartModeEnabled"
            :key="4.1"
            class="space-y-5"
          >
            <div
              v-if="cartItemCount === 0"
              class="space-y-4 py-10 text-center"
            >
              <p class="text-sm font-medium text-[var(--bk-muted)]">{{ t("cartEmpty") }}</p>
              <button
                type="button"
                class="bk-cta-primary bk-cta-primary--inline"
                @click="addAnotherSession"
              >
                {{ t("addSession") }}
              </button>
            </div>

            <div
              v-if="unifiedCartHoldExpiresAt && cart.length > 0"
              class="flex items-center justify-between rounded-[var(--bk-radius-sm)] border border-amber-100/80 bg-amber-50/70 px-3 py-2 text-sm font-medium text-amber-800"
            >
              <span class="flex items-center gap-2">
                <Clock class="h-3.5 w-3.5" />
                {{ t("slotHeld") }}
              </span>
              <span class="font-semibold tabular-nums">
                {{ unifiedCartHoldCountdown }}
              </span>
            </div>

            <ul
              v-if="cart && cart.length > 0"
              class="bk-theme-list"
            >
              <li
                v-for="group in cartDisplayGroups"
                :key="group.key"
                class="rounded-[var(--bk-radius-sm)] border border-[var(--bk-border)] bg-[var(--bk-card)] px-3 py-3 sm:px-4"
              >
                <!-- Package group -->
                <template v-if="group.type === 'package'">
                  <div class="bk-session-row !py-0">
                    <div class="bk-session-thumb">
                      <img
                        v-if="group.cover"
                        :src="group.cover"
                        :alt="group.name"
                        class="h-full w-full object-cover"
                      />
                      <div
                        v-else
                        class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                      >
                        <ImageIcon class="h-4 w-4" />
                      </div>
                    </div>
                    <div class="min-w-0 flex-1">
                      <p
                        class="text-[11px] font-medium uppercase tracking-wide text-[var(--bk-muted)]"
                      >
                        {{ t("packages") }}
                      </p>
                      <p class="text-[15px] font-semibold text-[var(--bk-text)] sm:text-base">
                        {{ group.name }}
                      </p>
                      <p class="mt-0.5 text-sm font-medium text-[var(--bk-muted)]">
                        {{ group.items.length }} {{ t("themesInPackage") }} ·
                        {{ group.paxCount }} {{ t("pax") }}
                      </p>
                    </div>
                    <div class="flex shrink-0 flex-col items-end gap-1">
                      <p class="text-[15px] font-semibold tabular-nums text-[var(--bk-text)] sm:text-base">
                        RM{{ formatPriceWhole(group.total) }}
                      </p>
                      <button
                        type="button"
                        class="flex h-8 w-8 items-center justify-center rounded-full text-[var(--bk-faint)] transition-colors hover:bg-red-50 hover:text-red-600"
                        :aria-label="`${t('removeFromCart')}: ${group.name}`"
                        @click="removePackageGroupFromCart(group.bookingGroupId)"
                      >
                        <Trash2 class="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <ul class="mt-3 space-y-2 border-t border-[var(--bk-border)] pt-3">
                    <li
                      v-for="item in group.items"
                      :key="item.id"
                      class="rounded-[var(--bk-radius-sm)] bg-[var(--bk-surface)]/50 px-2.5 py-2"
                    >
                      <div class="flex items-start justify-between gap-2">
                        <div class="min-w-0">
                          <p class="truncate text-sm font-semibold text-[var(--bk-text)]">
                            <span class="text-[var(--bk-muted)]"
                              >{{ item.packageSequence }}.
                            </span>
                            {{ item.theme.name }}
                          </p>
                          <p class="mt-0.5 text-xs font-medium text-[var(--bk-muted)]">
                            {{ formatDate(item.date) }}
                          </p>
                          <p class="text-xs font-semibold tabular-nums text-[var(--bk-text)]">
                            {{ formatSlotTimeRange(item.slot) }}
                          </p>
                        </div>
                      </div>
                    </li>
                  </ul>
                </template>

                <!-- Single theme session -->
                <template v-else>
                  <div class="bk-session-row !py-0">
                    <div class="bk-session-thumb">
                      <img
                        v-if="group.item.theme.images?.[0]"
                        :src="group.item.theme.images[0]"
                        :alt="group.item.theme.name"
                        class="h-full w-full object-cover"
                      />
                      <div
                        v-else
                        class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                      >
                        <ImageIcon class="h-4 w-4" />
                      </div>
                    </div>
                    <div class="min-w-0 flex-1">
                      <p class="text-[15px] font-semibold text-[var(--bk-text)] sm:text-base">
                        {{ group.item.theme.name }}
                      </p>
                      <p
                        v-if="
                          (group.item.theme.duration_options?.length ?? 0) > 1 ||
                          cartItemDurationOption(group.item)?.name?.trim()
                        "
                        class="mt-0.5 text-xs font-medium text-[var(--bk-muted)]"
                      >
                        {{ cartItemDurationLabel(group.item) }}
                      </p>
                      <p class="mt-0.5 text-sm font-medium text-[var(--bk-muted)]">
                        {{ formatDate(group.item.date) }}
                      </p>
                      <p class="mt-0.5 text-sm font-semibold tabular-nums text-[var(--bk-text)]">
                        {{ group.item.slot.start }} – {{ group.item.slot.end }}
                      </p>
                    </div>
                    <div class="flex shrink-0 flex-col items-end gap-1">
                      <p class="text-[15px] font-semibold tabular-nums text-[var(--bk-text)] sm:text-base">
                        RM{{ formatPriceWhole(group.item.total) }}
                      </p>
                      <button
                        type="button"
                        class="flex h-8 w-8 items-center justify-center rounded-full text-[var(--bk-faint)] transition-colors hover:bg-red-50 hover:text-red-600"
                        :aria-label="`${t('removeFromCart')}: ${group.item.theme.name}`"
                        @click="removeCartItem(group.index)"
                      >
                        <Trash2 class="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    class="mt-3 flex items-center gap-1 text-sm font-medium text-[var(--bk-muted)] transition-colors hover:text-[var(--bk-text)]"
                    :aria-expanded="expandedCartItems.has(group.item.id)"
                    @click="toggleCartItemExpansion(group.item.id)"
                  >
                    {{
                      expandedCartItems.has(group.item.id)
                        ? t("hideDetails")
                        : t("viewBreakdown")
                    }}
                    <ChevronDown
                      class="h-4 w-4 transition-transform"
                      :class="
                        expandedCartItems.has(group.item.id) ? 'rotate-180' : ''
                      "
                    />
                  </button>

                  <dl
                    v-if="expandedCartItems.has(group.item.id)"
                    class="bk-breakdown"
                  >
                    <div class="flex justify-between gap-4">
                      <dt>
                        {{ t("setPrice") }} ({{ cartItemBasePax(group.item) }}
                        {{ t("pax") }})
                      </dt>
                      <dd class="font-semibold tabular-nums text-[var(--bk-text)]">
                        RM{{ formatPriceWhole(cartItemBasePrice(group.item)) }}
                      </dd>
                    </div>

                    <div
                      v-if="
                        Math.max(
                          0,
                          group.item.pax - cartItemBasePax(group.item),
                        ) > 0
                      "
                      class="flex justify-between gap-4"
                    >
                      <dt>
                        {{ t("extraPaxLabel") }} ×{{
                          Math.max(
                            0,
                            group.item.pax - cartItemBasePax(group.item),
                          )
                        }}
                      </dt>
                      <dd class="font-semibold tabular-nums text-[var(--bk-text)]">
                        +RM{{
                          formatPriceWhole(
                            Math.max(
                              0,
                              group.item.pax - cartItemBasePax(group.item),
                            ) * group.item.theme.extra_pax_price,
                          )
                        }}
                      </dd>
                    </div>

                    <template
                      v-for="(qty, id) in group.item.addons"
                      :key="id"
                    >
                      <div
                        v-if="
                          qty > 0 && studioStore.addons.find((a) => a.id === id)
                        "
                        class="flex justify-between gap-4"
                      >
                        <dt class="truncate">
                          {{
                            studioStore.addons.find((a) => a.id === id)?.name
                          }}
                          ×{{ qty }}
                        </dt>
                        <dd class="font-semibold tabular-nums text-[var(--bk-text)]">
                          +RM{{
                            formatPriceWhole(
                              (studioStore.addons.find((a) => a.id === id)
                                ?.price || 0) * qty,
                            )
                          }}
                        </dd>
                      </div>
                    </template>
                  </dl>
                </template>
              </li>
            </ul>

            <button
              v-if="cartItemCount > 0"
              type="button"
              class="bk-cta-secondary w-full gap-2"
              @click="addAnotherSession"
            >
              <Plus class="h-4 w-4" />
              {{ t("addAnotherSession") }}
            </button>
          </div>

          <!-- Single Mode: Customer Information -->
          <div
            v-else-if="currentStep === 4 && !isCartModeEnabled"
            class="space-y-6"
          >
            <p class="text-sm text-gray-500">
              {{ t("fillDetailsNote") }}
            </p>

            <div
              v-if="isPackageMode && packageSummarySessions.length > 0"
              class="bk-summary-card space-y-3"
            >
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="bk-summary-card-label">
                    {{ t("bookingDetails") }}
                  </p>
                  <p class="mt-1 truncate text-sm font-semibold text-neutral-900">
                    {{ activePackage?.name }}
                  </p>
                </div>
                <span
                  class="shrink-0 text-sm font-semibold tabular-nums text-neutral-900"
                >
                  RM{{ formatPriceWhole(effectiveSingleModeTotal) }}
                </span>
              </div>

              <div class="space-y-2">
                <div
                  v-for="session in packageSummarySessions"
                  :key="`cust-pkg-${session.sequence}`"
                  class="flex items-center justify-between gap-3 rounded-[var(--bk-radius-sm)] border border-[var(--bk-border)] bg-white px-3 py-2.5"
                >
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-2">
                      <span
                        class="flex size-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[10px] font-semibold text-neutral-600"
                      >
                        {{ session.sequence }}
                      </span>
                      <span class="truncate text-sm font-semibold text-neutral-900">
                        {{ session.theme.name }}
                      </span>
                    </div>
                    <div
                      class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-7 text-xs text-neutral-500"
                    >
                      <span class="inline-flex items-center gap-1">
                        <Calendar class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                        {{ formatDate(session.date) }}
                      </span>
                      <span
                        class="inline-flex items-center gap-1 font-medium tabular-nums text-neutral-700"
                      >
                        <Clock class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                        {{ formatSlotTimeRange(session.slot) }}
                      </span>
                    </div>
                  </div>
                  <button
                    v-if="!isContinuousPackage"
                    type="button"
                    class="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900"
                    @click="editPackageSession(session.sequence)"
                  >
                    {{ t("editDetails") }}
                    <Pencil class="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <button
                type="button"
                class="flex w-full items-center justify-between gap-3 rounded-[var(--bk-radius-sm)] border border-[var(--bk-border)] bg-white px-3 py-2.5 text-left transition-colors hover:border-neutral-900"
                @click="editPackageDetailsFromSummary"
              >
                <span class="min-w-0">
                  <span class="block text-sm font-semibold text-neutral-900">
                    {{ t("packagePaxTitle") }}
                  </span>
                  <span class="mt-0.5 block text-xs text-neutral-500">
                    {{ packageSummaryPax }} {{ t("pax") }}
                    <template v-if="packageSummaryAddonLines.length > 0">
                      ·
                      {{
                        packageSummaryAddonLines
                          .map((line) => `${line.name} x${line.qty}`)
                          .join(", ")
                      }}
                    </template>
                  </span>
                </span>
                <span
                  class="flex shrink-0 items-center gap-1 text-xs font-medium text-neutral-500"
                >
                  {{ t("editDetails") }}
                  <Pencil class="h-3.5 w-3.5" />
                </span>
              </button>
            </div>

            <div class="space-y-5">
              <div class="space-y-1.5">
                <label for="name" class="bk-label">
                  {{ t("fullName") }}
                </label>
                <input
                  id="name"
                  v-model="customerInfo.name"
                  type="text"
                  autocomplete="name"
                  class="bk-input"
                  :class="{ 'bk-input--error': showFieldError('name') }"
                  :placeholder="t('enterFullName')"
                  @blur="onNameBlur"
                  @input="formErrors.name = ''"
                />
                <p v-if="showFieldError('name')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.name }}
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
                          countryCodes.find(
                            (c) => c.code === selectedCountryCode,
                          )?.flag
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
                    autocomplete="tel-national"
                    class="bk-input bk-input--flex"
                    :class="{ 'bk-input--error': showFieldError('phone') }"
                    :placeholder="t('enterPhone')"
                    @blur="onPhoneBlur"
                    @input="onLocalPhoneInput"
                  />
                </div>
                <p v-if="showFieldError('phone')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.phone }}
                </p>
                <p v-else class="bk-hint">
                  {{ t("preferWhatsApp") }}
                </p>
              </div>

              <div class="space-y-1.5">
                <label for="email" class="bk-label">
                  {{ t("email") }}
                </label>
                <input
                  id="email"
                  v-model="customerInfo.email"
                  type="email"
                  autocomplete="email"
                  class="bk-input"
                  :class="{ 'bk-input--error': showFieldError('email') }"
                  :placeholder="t('enterEmail')"
                  @blur="onEmailBlur"
                  @input="formErrors.email = ''"
                />
                <p v-if="showFieldError('email')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.email }}
                </p>
                <p v-else class="bk-hint">
                  {{ t("emailConfirmationNote") }}
                </p>
              </div>
            </div>
          </div>

          <!-- Cart Mode: Customer Information -->
          <div
            v-else-if="currentStep === 5 && isCartModeEnabled"
            :key="5.1"
            class="space-y-6"
          >
            <p class="text-sm text-gray-500">
              {{ t("fillDetailsNote") }}
            </p>

            <div class="space-y-5">
              <div class="space-y-1.5">
                <label for="cart-name" class="bk-label">
                  {{ t("fullName") }}
                </label>
                <input
                  id="cart-name"
                  v-model="customerInfo.name"
                  type="text"
                  autocomplete="name"
                  class="bk-input"
                  :class="{ 'bk-input--error': showFieldError('name') }"
                  :placeholder="t('enterFullName')"
                  @blur="onNameBlur"
                  @input="formErrors.name = ''"
                />
                <p v-if="showFieldError('name')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.name }}
                </p>
              </div>

              <div class="space-y-1.5">
                <label for="cart-phone" class="bk-label">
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
                          countryCodes.find(
                            (c) => c.code === selectedCountryCode,
                          )?.flag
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
                    id="cart-phone"
                    v-model="localPhone"
                    type="tel"
                    autocomplete="tel-national"
                    class="bk-input bk-input--flex"
                    :class="{ 'bk-input--error': showFieldError('phone') }"
                    :placeholder="t('enterPhone')"
                    @blur="onPhoneBlur"
                    @input="onLocalPhoneInput"
                  />
                </div>
                <p v-if="showFieldError('phone')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.phone }}
                </p>
                <p v-else class="bk-hint">
                  {{ t("preferWhatsApp") }}
                </p>
              </div>

              <div class="space-y-1.5">
                <label for="cart-email" class="bk-label">
                  {{ t("email") }}
                </label>
                <input
                  id="cart-email"
                  v-model="customerInfo.email"
                  type="email"
                  autocomplete="email"
                  class="bk-input"
                  :class="{ 'bk-input--error': showFieldError('email') }"
                  :placeholder="t('enterEmail')"
                  @blur="onEmailBlur"
                  @input="formErrors.email = ''"
                />
                <p v-if="showFieldError('email')" class="bk-field-error">
                  <AlertCircle class="h-3.5 w-3.5 shrink-0" />
                  {{ formErrors.email }}
                </p>
                <p v-else class="bk-hint">
                  {{ t("emailConfirmationNote") }}
                </p>
              </div>
            </div>
          </div>

          <!-- Step 6: Conditional - Terms & Conditions (Cart Mode) or Summary (Single Mode) -->
          <!-- Cart Mode: Terms & Conditions -->
          <div
            v-else-if="currentStep === 6 && isCartModeEnabled"
            class="space-y-6"
          >
            <div v-if="loadingTerms" class="flex justify-center py-10">
              <Loader2 class="h-6 w-6 animate-spin text-gray-400" />
            </div>

            <div v-else-if="termsContent" class="bk-terms-scroll">
              <div
                class="bk-terms-scroll-body bk-terms-prose"
                v-html="sanitize(termsContentHtml)"
              />
            </div>

            <p v-else class="py-10 text-center text-sm text-gray-500">
              {{
                t("noTermsConfigured") ||
                "Tiada terma dan syarat dikonfigurasi."
              }}
            </p>

            <label class="bk-terms-agree">
              <input v-model="termsAccepted" type="checkbox" class="peer sr-only" />
              <span
                class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-gray-900 peer-focus-visible:ring-offset-2"
                :class="
                  termsAccepted
                    ? 'border-gray-900 bg-gray-900'
                    : 'border-gray-300 bg-white'
                "
              >
                <Check v-if="termsAccepted" class="h-3.5 w-3.5 text-white" />
              </span>
              <span class="min-w-0">
                <span class="text-sm font-medium text-gray-900">
                  {{ t("agreeToTerms") }}
                </span>
                <span class="mt-0.5 block text-sm text-gray-500">
                  {{
                    t("termsAcceptanceNote") ||
                    "Saya telah membaca dan memahami semua terma dan syarat di atas."
                  }}
                </span>
              </span>
            </label>
          </div>

          <!-- Single Mode: Terms & Conditions -->
          <div
            v-else-if="currentStep === 5 && !isCartModeEnabled"
            class="space-y-6"
          >
            <div v-if="loadingTerms" class="flex justify-center py-10">
              <Loader2 class="h-6 w-6 animate-spin text-gray-400" />
            </div>

            <div v-else-if="termsContent" class="bk-terms-scroll">
              <div
                class="bk-terms-scroll-body bk-terms-prose"
                v-html="sanitize(termsContentHtml)"
              />
            </div>

            <p v-else class="py-10 text-center text-sm text-gray-500">
              {{
                t("noTermsConfigured") ||
                "Tiada terma dan syarat dikonfigurasi."
              }}
            </p>

            <label class="bk-terms-agree">
              <input v-model="termsAccepted" type="checkbox" class="peer sr-only" />
              <span
                class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-gray-900 peer-focus-visible:ring-offset-2"
                :class="
                  termsAccepted
                    ? 'border-gray-900 bg-gray-900'
                    : 'border-gray-300 bg-white'
                "
              >
                <Check v-if="termsAccepted" class="h-3.5 w-3.5 text-white" />
              </span>
              <span class="min-w-0">
                <span class="text-sm font-medium text-gray-900">
                  {{ t("agreeToTerms") }}
                </span>
                <span class="mt-0.5 block text-sm text-gray-500">
                  {{
                    t("termsAcceptanceNote") ||
                    "Saya telah membaca dan memahami semua terma dan syarat di atas."
                  }}
                </span>
              </span>
            </label>
          </div>

          <!-- Step 7: Summary (Cart Mode) -->
          <div
            v-else-if="currentStep === 7 && isCartModeEnabled"
            class="space-y-4"
          >
            <p class="text-sm font-medium text-[var(--bk-muted)]">
              {{ t("bookingSummaryDescription") }}
            </p>

            <div
              v-if="unifiedCartHoldExpiresAt && cart.length > 0"
              class="flex items-center justify-between rounded-xl border border-amber-100/80 bg-amber-50/70 px-3 py-2 text-sm font-medium text-amber-800"
            >
              <div class="flex items-center gap-2">
                <Clock class="h-3.5 w-3.5" />
                <span>{{ t("slotHeld") }}</span>
              </div>
              <div class="font-semibold tabular-nums">
                {{ unifiedCartHoldCountdown }}
              </div>
            </div>

            <!-- Customer Details -->
            <div class="bk-summary-card">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="bk-summary-card-label">
                    {{ t("customerDetails") }}
                  </p>
                  <h3 class="bk-title mt-1.5 text-base">
                    {{ customerInfo.name }}
                  </h3>
                  <div
                    class="mt-1.5 flex flex-col gap-1 text-sm font-medium text-neutral-500 sm:flex-row sm:items-center sm:gap-3"
                  >
                    <div class="flex items-center gap-1.5">
                      <Phone class="h-3.5 w-3.5 shrink-0" />
                      <span class="truncate">{{ customerInfo.phone }}</span>
                    </div>
                    <div class="hidden h-3 w-px bg-neutral-200 sm:block" />
                    <div class="flex min-w-0 items-center gap-1.5">
                      <Mail class="h-3.5 w-3.5 shrink-0" />
                      <span class="truncate">{{ customerInfo.email }}</span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  class="bk-summary-edit"
                  :aria-label="t('customerInformation')"
                  @click="currentStep = 5"
                >
                  <Pencil class="h-4 w-4" />
                </button>
              </div>
            </div>

            <!-- Booking Details -->
            <div class="bk-summary-card space-y-4">
              <div class="flex items-start justify-between gap-3">
                <p class="bk-summary-card-label">
                  {{ t("bookingDetails") }}
                </p>
                <button
                  type="button"
                  class="bk-summary-edit"
                  :aria-label="t('bookingDetails')"
                  @click="currentStep = 4"
                >
                  <Pencil class="h-4 w-4" />
                </button>
              </div>

              <div
                v-for="group in cartDisplayGroups"
                :key="group.key"
                class="space-y-3"
              >
                <template v-if="group.type === 'package'">
                  <div class="bk-session-row !py-0">
                    <div class="bk-session-thumb">
                      <img
                        v-if="group.cover"
                        :src="group.cover"
                        :alt="group.name"
                        class="h-full w-full object-cover"
                      />
                      <div
                        v-else
                        class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                      >
                        <ImageIcon class="h-4 w-4" />
                      </div>
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="flex items-start justify-between gap-3">
                        <div class="min-w-0">
                          <p
                            class="text-[11px] font-medium uppercase tracking-wide text-neutral-500"
                          >
                            {{ t("packages") }}
                          </p>
                          <h4 class="bk-title truncate text-[15px] sm:text-base">
                            {{ group.name }}
                          </h4>
                          <p class="mt-0.5 text-xs text-neutral-500">
                            {{ group.items.length }}
                            {{ t("themesInPackage") }} · {{ group.paxCount }}
                            {{ t("pax") }}
                          </p>
                        </div>
                        <span
                          class="shrink-0 text-[15px] font-semibold tabular-nums sm:text-base"
                        >
                          RM{{ formatPriceWhole(group.basePrice) }}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div class="mt-3 space-y-2">
                    <div
                      v-for="item in group.items"
                      :key="item.id"
                      class="rounded-xl border border-[#E5E0D5] bg-white px-3 py-2.5"
                    >
                      <div class="flex items-center gap-2">
                        <span
                          class="flex size-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[10px] font-semibold text-neutral-600"
                        >
                          {{ item.packageSequence }}
                        </span>
                        <h4 class="bk-title truncate text-sm sm:text-[15px]">
                          {{ item.theme.name }}
                        </h4>
                      </div>
                      <div
                        class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-7 text-xs font-medium text-neutral-500"
                      >
                        <span class="inline-flex items-center gap-1.5">
                          <Calendar class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                          {{ formatDate(item.date) }}
                        </span>
                        <span
                          class="inline-flex items-center gap-1.5 font-semibold tabular-nums text-neutral-900"
                        >
                          <Clock class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                          {{ formatSlotTimeRange(item.slot) }}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div class="bk-summary-extras">
                    <div class="bk-summary-extra-row">
                      <span class="text-neutral-500">
                        {{ t("paxCount") }}
                      </span>
                      <span class="font-medium tabular-nums text-neutral-900">
                        {{ group.paxCount }} {{ t("pax") }}
                      </span>
                    </div>
                    <div
                      v-if="cartGroupExtraPaxCost(group) > 0"
                      class="bk-summary-extra-row"
                    >
                      <span class="text-neutral-500">
                        + {{ t("extraPaxLabel") }} (x{{
                          cartGroupExtraPaxCount(group)
                        }})
                      </span>
                      <span class="font-medium tabular-nums text-neutral-900">
                        +RM{{ formatPriceWhole(cartGroupExtraPaxCost(group)) }}
                      </span>
                    </div>
                    <div
                      v-for="line in cartGroupAddonLines(group)"
                      :key="line.id"
                      class="bk-summary-extra-row"
                    >
                      <span class="text-neutral-500">
                        + {{ line.name }} (x{{ line.qty }})
                      </span>
                      <span class="font-medium tabular-nums text-neutral-900">
                        +RM{{ formatPriceWhole(line.total) }}
                      </span>
                    </div>
                  </div>

                  <div
                    v-if="validatedCoupon && cartGroupDiscount(group) > 0"
                    class="flex items-center justify-between rounded-lg border-t border-green-100 bg-green-50/50 px-2 py-2"
                  >
                    <span
                      class="flex items-center gap-1 text-xs font-medium text-green-700"
                    >
                      <Ticket class="h-3 w-3" />
                      {{ t("discountApplied") }} ({{ validatedCoupon.code }})
                    </span>
                    <span class="text-sm font-medium tabular-nums text-green-600">
                      -RM{{ formatPriceWhole(cartGroupDiscount(group)) }}
                    </span>
                  </div>

                  <div
                    class="flex items-center justify-between border-t border-neutral-100 pt-3"
                  >
                    <span class="text-sm font-medium text-neutral-500">
                      {{ t("total") || "Total" }}
                    </span>
                    <span class="font-semibold tabular-nums text-neutral-900">
                      RM{{ formatPriceWhole(group.total - cartGroupDiscount(group)) }}
                    </span>
                  </div>
                </template>

                <template v-else>
                  <div class="bk-session-row !py-0">
                    <div class="bk-session-thumb">
                      <img
                        v-if="group.item.theme.images?.[0]"
                        :src="group.item.theme.images[0]"
                        :alt="group.item.theme.name"
                        class="h-full w-full object-cover"
                      />
                      <div
                        v-else
                        class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                      >
                        <ImageIcon class="h-4 w-4" />
                      </div>
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="mb-1 flex items-start justify-between gap-3">
                        <div class="flex min-w-0 flex-wrap items-center gap-2">
                          <h4 class="bk-title truncate text-[15px] sm:text-base">
                            {{ group.item.theme.name }}
                          </h4>
                          <span
                            v-if="
                              validatedCoupon &&
                              isCartItemEligibleForCoupon(group.index)
                            "
                            class="inline-flex items-center gap-1 rounded bg-green-100 px-1.5 py-0.5 text-[11px] font-semibold text-green-800"
                          >
                            <Ticket class="h-3 w-3" />
                            {{ validatedCoupon.code }}
                          </span>
                        </div>
                        <span
                          class="shrink-0 text-[15px] font-semibold tabular-nums sm:text-base"
                        >
                          RM{{
                            formatPriceWhole(cartItemBasePrice(group.item))
                          }}
                        </span>
                      </div>
                      <div class="space-y-1.5 text-sm font-medium text-neutral-500">
                        <p
                          v-if="
                            (group.item.theme.duration_options?.length ?? 0) >
                              1 ||
                            cartItemDurationOption(group.item)?.name?.trim()
                          "
                          class="text-xs font-medium text-neutral-500"
                        >
                          {{ cartItemDurationLabel(group.item) }}
                        </p>
                        <p>{{ formatDate(group.item.date) }}</p>
                        <p class="font-semibold tabular-nums text-neutral-900">
                          {{ group.item.slot.start }} -
                          {{ group.item.slot.end }}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div
                    v-if="
                      Math.max(
                        0,
                        group.item.pax - cartItemBasePax(group.item),
                      ) > 0 ||
                      Object.values(group.item.addons).some((v) => v > 0)
                    "
                    class="bk-summary-extras"
                  >
                    <div
                      v-if="
                        Math.max(
                          0,
                          group.item.pax - cartItemBasePax(group.item),
                        ) > 0
                      "
                      class="bk-summary-extra-row"
                    >
                      <span class="text-neutral-500">
                        + {{ t("extraPaxLabel") }} (x{{
                          Math.max(
                            0,
                            group.item.pax - cartItemBasePax(group.item),
                          )
                        }})
                      </span>
                      <span class="font-medium tabular-nums text-neutral-900">
                        +RM{{
                          formatPriceWhole(
                            Math.max(
                              0,
                              group.item.pax - cartItemBasePax(group.item),
                            ) * group.item.theme.extra_pax_price,
                          )
                        }}
                      </span>
                    </div>
                    <template
                      v-for="(qty, id) in group.item.addons"
                      :key="id"
                    >
                      <div
                        v-if="
                          qty > 0 &&
                          studioStore.addons.find((a) => a.id === id)
                        "
                        class="bk-summary-extra-row"
                      >
                        <span class="text-neutral-500">
                          +
                          {{
                            studioStore.addons.find((a) => a.id === id)?.name
                          }}
                          (x{{ qty }})
                        </span>
                        <span class="font-medium tabular-nums text-neutral-900">
                          +RM{{
                            formatPriceWhole(
                              (studioStore.addons.find((a) => a.id === id)
                                ?.price || 0) * qty,
                            )
                          }}
                        </span>
                      </div>
                    </template>
                  </div>

                  <div
                    class="mt-3 flex items-center justify-between border-t border-neutral-100 pt-3"
                  >
                    <span class="text-sm font-medium text-neutral-500">
                      {{ t("total") || "Total" }}
                    </span>
                    <span class="font-semibold tabular-nums text-neutral-900">
                      RM{{
                        formatPriceWhole(
                          group.item.total - getCartItemDiscount(group.index),
                        )
                      }}
                    </span>
                  </div>
                </template>
              </div>
            </div>

            <!-- Coupon -->
            <div class="bk-summary-card">
              <div v-if="!validatedCoupon" class="flex gap-2">
                <input
                  v-model="couponCode"
                  type="text"
                  :placeholder="t('haveCoupon')"
                  class="bk-input bk-input--flex bk-coupon-input"
                  @keydown.enter.prevent="handleApplyCoupon"
                />
                <button
                  type="button"
                  class="bk-coupon-apply"
                  :class="
                    couponCode.trim()
                      ? 'bk-coupon-apply--ready'
                      : 'bk-coupon-apply--idle'
                  "
                  :disabled="!couponCode.trim() || isValidatingCoupon"
                  @click="handleApplyCoupon"
                >
                  {{ isValidatingCoupon ? "..." : t("apply") || "Guna" }}
                </button>
              </div>

              <p v-if="couponError" class="mt-2 text-xs text-red-600">
                {{ couponError }}
              </p>

              <div
                v-if="validatedCoupon"
                class="space-y-2 rounded-xl bg-green-50 px-3 py-2.5"
              >
                <div class="flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <Ticket class="h-4 w-4 text-green-700" />
                    <span class="font-semibold text-green-800">{{
                      validatedCoupon.code
                    }}</span>
                    <span class="text-sm text-green-600"
                      >(-RM{{ formatPriceWhole(discountAmount) }})</span
                    >
                  </div>
                  <button
                    type="button"
                    :aria-label="validatedCoupon.code"
                    class="rounded-full p-1 text-green-700 transition-colors hover:bg-green-100"
                    @click="removeCoupon"
                  >
                    <X class="h-4 w-4" />
                  </button>
                </div>
                <div
                  v-if="
                    validatedCoupon.eligible_indices &&
                    validatedCoupon.eligible_indices.length > 0 &&
                    validatedCoupon.eligible_indices.length < cart.length
                  "
                  class="text-xs text-green-700"
                >
                  <span class="font-medium">
                    {{ t("appliedToSessions") }}:
                  </span>
                  <span class="ml-1">
                    {{ validatedCoupon.eligible_indices.length }}
                    {{ t("of") }} {{ cart.length }} {{ t("sessions") }} ({{
                      validatedCoupon.eligible_indices
                        .map((i) => i + 1)
                        .join(", ")
                    }})
                  </span>
                </div>
              </div>
            </div>

            <div
              v-if="allowsCustomerPaymentChoice"
              class="space-y-2 rounded-xl border border-neutral-200 bg-white p-3"
            >
              <div class="space-y-0.5">
                <p class="text-sm font-medium text-neutral-900">
                  {{ t("choosePaymentType") }}
                </p>
                <p class="text-xs text-neutral-500">
                  {{ t("choosePaymentTypeDescription") }}
                </p>
              </div>
              <div class="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  class="rounded-xl border px-3 py-2.5 text-left text-sm transition-colors"
                  :class="
                    customerPaymentChoice === 'deposit'
                      ? 'border-[var(--bk-accent)] bg-[var(--bk-accent)]/5'
                      : 'border-neutral-200 hover:border-neutral-300'
                  "
                  @click="customerPaymentChoice = 'deposit'"
                >
                  <span class="font-medium text-neutral-900">{{
                    t("payDeposit")
                  }}</span>
                  <span class="mt-0.5 block text-xs text-neutral-500">
                    {{
                      t("payDepositNowAmount", {
                        amount: formatPriceWhole(effectiveDepositAmount),
                      })
                    }}
                  </span>
                </button>
                <button
                  type="button"
                  class="rounded-xl border px-3 py-2.5 text-left text-sm transition-colors"
                  :class="
                    customerPaymentChoice === 'full'
                      ? 'border-[var(--bk-accent)] bg-[var(--bk-accent)]/5'
                      : 'border-neutral-200 hover:border-neutral-300'
                  "
                  @click="customerPaymentChoice = 'full'"
                >
                  <span class="font-medium text-neutral-900">{{
                    t("payFullPayment")
                  }}</span>
                  <span class="mt-0.5 block text-xs text-neutral-500">
                    {{
                      t("payFullNowAmount", {
                        amount: formatPriceWhole(grandTotal),
                      })
                    }}
                  </span>
                </button>
              </div>
            </div>

            <!-- Amount Summary -->
            <div class="bk-summary-amount">
              <div class="bk-summary-amount-body">
                <h4 class="text-sm font-medium text-neutral-900">
                  {{ t("amountSummary") }}
                </h4>

                <div
                  v-if="cart.length > 1"
                  class="space-y-2 rounded-xl bg-neutral-50 px-3 py-3"
                >
                  <p class="text-xs font-medium text-neutral-500">
                    {{ t("sessionsCalculation") }}
                  </p>
                  <div class="flex justify-between text-sm">
                    <span class="text-neutral-600">
                      {{ cart.length }} {{ t("sessionsInCart") }}
                    </span>
                    <span class="font-medium text-neutral-700">
                      RM{{ formatPriceWhole(subtotalBeforeDiscount) }}
                    </span>
                  </div>
                  <p class="text-xs text-neutral-500">
                    {{ t("sessionsSubtotal") }} ({{ cart.length }} ×
                    {{ t("session") }})
                  </p>
                </div>

                <div
                  v-if="validatedCoupon"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">{{
                    t("subtotalBeforeDiscount")
                  }}</span>
                  <span class="font-medium text-neutral-900"
                    >RM{{ formatPriceWhole(subtotalBeforeDiscount) }}</span
                  >
                </div>

                <div
                  v-if="validatedCoupon && discountAmount > 0"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">
                    {{ t("discountApplied") }}
                    ({{ validatedCoupon.code }})
                  </span>
                  <span class="font-medium text-green-600"
                    >-RM{{ formatPriceWhole(discountAmount) }}</span
                  >
                </div>

                <div class="flex justify-between text-sm font-medium">
                  <span class="text-neutral-700">{{
                    t("totalAfterDiscount")
                  }}</span>
                  <span class="text-neutral-900"
                    >RM{{ formatPriceWhole(grandTotal) }}</span
                  >
                </div>

                <template v-if="effectivePaymentType === 'deposit'">
                  <div
                    v-if="cartDepositPerItem.length > 0"
                    class="space-y-1.5 rounded-xl bg-neutral-50 px-3 py-3"
                  >
                    <p class="text-xs font-medium text-neutral-500">
                      {{ t("depositPerSessionBreakdown") }}
                    </p>
                    <div
                      v-for="(dep, idx) in cartDepositPerItem"
                      :key="idx"
                      class="flex justify-between text-sm"
                    >
                      <span class="text-neutral-600">
                        {{ t("sessionNumber", { n: idx + 1 }) }}
                        <span class="text-xs text-neutral-400">
                          ({{ cart[idx].theme.name }},
                          {{ formatDate(cart[idx].date) }})
                        </span>
                      </span>
                      <span class="font-medium text-neutral-700">
                        RM{{ formatPriceWhole(dep) }}
                      </span>
                    </div>
                    <div class="mt-1.5 border-t border-neutral-200 pt-1.5">
                      <div class="flex justify-between text-sm">
                        <span class="font-medium text-neutral-600">{{
                          t("depositPayNow")
                        }}</span>
                        <span class="font-medium text-neutral-900">
                          RM{{ formatPriceWhole(effectiveDepositAmount) }}
                        </span>
                      </div>
                      <p class="mt-1 text-xs text-neutral-500">
                        {{
                          t(
                            depositExplanation.key,
                            depositExplanation.params,
                          )
                        }}
                        <template
                          v-if="
                            depositAmount > 0 &&
                            effectiveDepositAmount < depositAmount
                          "
                        >
                          · {{ t("depositDiscountNote") }}
                        </template>
                      </p>
                    </div>
                  </div>
                  <div v-else>
                    <div class="flex justify-between text-sm">
                      <span class="text-neutral-600">{{
                        t("depositPayNow")
                      }}</span>
                      <span class="font-medium text-neutral-900"
                        >RM{{
                          formatPriceWhole(effectiveDepositAmount)
                        }}</span
                      >
                    </div>
                    <p class="mt-1 text-xs text-neutral-500">
                      {{
                        t(depositExplanation.key, depositExplanation.params)
                      }}
                      <template
                        v-if="
                          depositAmount > 0 &&
                          effectiveDepositAmount < depositAmount
                        "
                      >
                        · {{ t("depositDiscountNote") }}
                      </template>
                    </p>
                  </div>
                  <div class="flex justify-between text-sm">
                    <span class="text-neutral-600">{{
                      t("balancePayAtStudio")
                    }}</span>
                    <span class="font-medium text-neutral-700"
                      >RM{{ formatPriceWhole(effectiveBalance) }}</span
                    >
                  </div>
                </template>

                <div
                  v-if="chipFeeToAdd > 0"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">{{ t("chipFee") }}</span>
                  <span class="font-medium text-neutral-900">RM1.00</span>
                </div>
              </div>

              <div class="bk-summary-amount-footer">
                <div class="flex items-center justify-between gap-3">
                  <span class="text-base font-medium text-neutral-900">
                    {{ t("amountToPay") }}
                  </span>
                  <span
                    class="text-xl font-semibold tabular-nums text-neutral-900"
                  >
                    RM{{ formatPriceWhole(amountToPayNow) }}
                  </span>
                </div>
                <p class="mt-1 text-xs leading-relaxed text-neutral-500">
                  {{
                    effectivePaymentType === "deposit"
                      ? t("amountToPayExplanation")
                      : t("fullPaymentExplanation")
                  }}
                </p>
              </div>
            </div>
          </div>

          <!-- Single Mode: Summary -->
          <div
            v-else-if="currentStep === 6 && !isCartModeEnabled"
            class="space-y-4"
          >
            <p class="text-sm font-medium text-[var(--bk-muted)]">
              {{ t("bookingSummaryDescription") }}
            </p>

            <div
              v-if="confirmedSlot && holdExpiresAt"
              class="flex items-center gap-2 rounded-[var(--bk-radius)] border border-[var(--bk-border)] bg-[#f6f3eb] px-3.5 py-2 text-xs font-medium text-[#78552b]"
            >
              <Clock class="h-3.5 w-3.5 shrink-0" />
              <span>
                {{ t("slotReservedFor").split("{time}")[0] }}
                <span class="tabular-nums">{{ holdCountdown }}</span>
                {{ t("slotReservedFor").split("{time}")[1] || "" }}
              </span>
            </div>

            <!-- Customer Details -->
            <div class="bk-summary-card">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <p class="bk-summary-card-label">
                    {{ t("customerDetails") }}
                  </p>
                  <h3 class="bk-title mt-1.5 text-base">
                    {{ customerInfo.name }}
                  </h3>
                  <div
                    class="mt-1.5 flex flex-col gap-1 text-sm font-medium text-neutral-500 sm:flex-row sm:items-center sm:gap-3"
                  >
                    <div class="flex items-center gap-1.5">
                      <Phone class="h-3.5 w-3.5 shrink-0" />
                      <span class="truncate">{{ customerInfo.phone }}</span>
                    </div>
                    <div class="hidden h-3 w-px bg-neutral-200 sm:block" />
                    <div class="flex min-w-0 items-center gap-1.5">
                      <Mail class="h-3.5 w-3.5 shrink-0" />
                      <span class="truncate">{{ customerInfo.email }}</span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  class="bk-summary-edit"
                  :aria-label="t('customerInformation')"
                  @click="currentStep = 4"
                >
                  <Pencil class="h-4 w-4" />
                </button>
              </div>
            </div>

            <!-- Booking Details -->
            <div class="bk-summary-card">
              <div class="mb-3 flex items-start justify-between gap-3">
                <p class="bk-summary-card-label">
                  {{ t("bookingDetails") }}
                </p>
                <button
                  type="button"
                  class="bk-summary-edit"
                  :aria-label="t('bookingDetails')"
                  @click="currentStep = 3"
                >
                  <Pencil class="h-4 w-4" />
                </button>
              </div>

              <!-- Package summary -->
              <template v-if="isPackageMode && activePackage">
                <div class="bk-session-row !py-0">
                  <div class="bk-session-thumb">
                    <img
                      v-if="packageCoverImage"
                      :src="packageCoverImage"
                      :alt="activePackage.name"
                      class="h-full w-full object-cover"
                    />
                    <div
                      v-else
                      class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                    >
                      <ImageIcon class="h-4 w-4" />
                    </div>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-start justify-between gap-3">
                      <div class="min-w-0">
                        <p
                          class="text-[11px] font-medium uppercase tracking-wide text-neutral-500"
                        >
                          {{ t("packages") }}
                        </p>
                        <h4 class="bk-title truncate text-[15px] sm:text-base">
                          {{ activePackage.name }}
                        </h4>
                        <p class="mt-0.5 text-xs text-neutral-500">
                          {{ packageSummarySessions.length }}
                          {{ t("themesInPackage") }} · {{ packageSummaryPax }}
                          {{ t("pax") }}
                        </p>
                      </div>
                      <span
                        class="shrink-0 text-[15px] font-semibold tabular-nums sm:text-base"
                      >
                        RM{{ formatPriceWhole(activePackage.basePrice) }}
                      </span>
                    </div>
                  </div>
                </div>

                <div class="mt-3 space-y-2">
                  <div
                    v-for="session in packageSummarySessions"
                    :key="session.sequence"
                    class="rounded-xl border border-[#E5E0D5] bg-white px-3 py-2.5"
                  >
                    <div class="flex items-center justify-between gap-3">
                      <div class="flex min-w-0 items-center gap-2">
                        <span
                          class="flex size-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[10px] font-semibold text-neutral-600"
                        >
                          {{ session.sequence }}
                        </span>
                        <h4 class="bk-title truncate text-sm sm:text-[15px]">
                          {{ session.theme.name }}
                        </h4>
                      </div>
                      <button
                        v-if="!isContinuousPackage"
                        type="button"
                        class="bk-summary-edit !h-7 !w-7"
                        :aria-label="t('change')"
                        @click="editPackageSession(session.sequence)"
                      >
                        <Pencil class="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div
                      class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-7 text-xs font-medium text-neutral-500"
                    >
                      <span class="inline-flex items-center gap-1.5">
                        <Calendar class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                        {{ formatDate(session.date) }}
                      </span>
                      <span
                        class="inline-flex items-center gap-1.5 font-semibold tabular-nums text-neutral-900"
                      >
                        <Clock class="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                        {{ formatSlotTimeRange(session.slot) }}
                      </span>
                    </div>
                  </div>
                </div>

                <div class="bk-summary-extras mt-3">
                  <div
                    v-if="packageSpecialPricingApplied !== 0"
                    class="bk-summary-extra-row"
                  >
                    <span class="text-neutral-500">
                      {{ packageSpecialPricingApplied > 0 ? "+" : "-" }}
                      {{ packageSpecialPricingLabel || t("specialDate") }}
                    </span>
                    <span
                      class="font-medium tabular-nums"
                      :class="
                        packageSpecialPricingApplied > 0
                          ? 'text-neutral-900'
                          : 'text-green-600'
                      "
                    >
                      {{ packageSpecialPricingApplied > 0 ? "+" : "-" }}RM{{
                        formatPriceWhole(Math.abs(packageSpecialPricingApplied))
                      }}
                    </span>
                  </div>
                  <div class="bk-summary-extra-row items-center">
                    <span class="text-neutral-500">
                      {{ t("paxCount") }}
                    </span>
                    <div class="flex items-center gap-2">
                      <span class="font-medium tabular-nums text-neutral-900">
                        {{ packageSummaryPax }} {{ t("pax") }}
                      </span>
                      <button
                        type="button"
                        class="inline-flex items-center gap-1 text-xs font-medium text-neutral-500 transition-colors hover:text-neutral-900"
                        @click="editPackageDetailsFromSummary"
                      >
                        <Pencil class="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <div
                    v-if="packageSummaryExtraPaxCost > 0"
                    class="bk-summary-extra-row"
                  >
                    <span class="text-neutral-500">
                      + {{ t("extraPaxLabel") }} (x{{
                        packageSummaryExtraPaxCount
                      }})
                    </span>
                    <span class="font-medium tabular-nums text-neutral-900">
                      +RM{{ formatPriceWhole(packageSummaryExtraPaxCost) }}
                    </span>
                  </div>
                  <div
                    v-for="line in packageSummaryAddonLines"
                    :key="line.id"
                    class="bk-summary-extra-row"
                  >
                    <span class="text-neutral-500">
                      + {{ line.name }} (x{{ line.qty }})
                    </span>
                    <span class="font-medium tabular-nums text-neutral-900">
                      +RM{{ formatPriceWhole(line.total) }}
                    </span>
                  </div>
                </div>
              </template>

              <!-- Theme Item -->
              <template v-else>
                <div class="bk-session-row !py-0">
                  <div class="bk-session-thumb">
                    <img
                      v-if="selectedTheme?.images?.[0]"
                      :src="selectedTheme.images[0]"
                      :alt="selectedTheme?.name"
                      class="h-full w-full object-cover"
                    />
                    <div
                      v-else
                      class="flex h-full w-full items-center justify-center text-[var(--bk-faint)]"
                    >
                      <ImageIcon class="h-4 w-4" />
                    </div>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="mb-1 flex items-start justify-between gap-3">
                      <h4 class="bk-title truncate text-[15px] sm:text-base">
                        {{ selectedTheme?.name }}
                      </h4>
                      <span
                        class="shrink-0 text-[15px] font-semibold tabular-nums sm:text-base"
                      >
                        RM{{ formatPriceWhole(themeDisplayBasePrice) }}
                      </span>
                    </div>
                    <div class="mt-1 space-y-2">
                      <p
                        v-if="
                          selectedDurationOption &&
                          (showDurationOptionPicker ||
                            selectedDurationOption.name?.trim())
                        "
                        class="text-xs font-medium text-neutral-500"
                      >
                        {{ durationOptionDisplayLabel(selectedDurationOption) }}
                      </p>
                      <p
                        class="flex items-center gap-2 text-sm font-medium text-neutral-500"
                      >
                        <Calendar class="h-4 w-4 shrink-0 text-neutral-400" />
                        {{ formatDate(selectedDate) }}
                      </p>
                      <div
                        v-if="
                          isMultipleSlotEnabled && confirmedSlots.length > 0
                        "
                        class="flex flex-wrap gap-1"
                      >
                        <span
                          v-for="slot in confirmedSlots"
                          :key="slot.hold?.holdId || slot.id"
                          class="bk-time-pill"
                        >
                          {{ slot.start }}
                        </span>
                      </div>
                      <p
                        v-else
                        class="text-sm font-semibold tabular-nums text-neutral-900"
                      >
                        {{ selectedSlot?.start }} - {{ selectedSlot?.end }}
                      </p>
                    </div>
                  </div>
                </div>

                <div
                  v-if="
                    extraPaxCost > 0 ||
                    Object.values(selectedAddons).some((v) => v > 0) ||
                    specialPricingAmount !== 0
                  "
                  class="bk-summary-extras"
                >
                  <div
                    v-if="specialPricingAmount !== 0"
                    class="bk-summary-extra-row"
                  >
                    <span class="text-neutral-500">
                      {{ specialPricingAmount > 0 ? "+" : "-" }}
                      {{ specialPricingMessage || t("specialDate") }}
                    </span>
                    <span
                      class="font-medium tabular-nums"
                      :class="
                        specialPricingAmount > 0
                          ? 'text-neutral-900'
                          : 'text-green-600'
                      "
                    >
                      {{ specialPricingAmount > 0 ? "+" : "-" }}RM{{
                        formatPriceWhole(Math.abs(specialPricingAmount))
                      }}
                    </span>
                  </div>

                  <div v-if="extraPaxCost > 0" class="bk-summary-extra-row">
                    <span class="text-neutral-500">
                      + {{ t("extraPaxLabel") }} (x{{
                        paxCount - themeEffectiveBasePax
                      }})
                    </span>
                    <span class="font-medium tabular-nums text-neutral-900"
                      >+RM{{ formatPriceWhole(extraPaxCost) }}</span
                    >
                  </div>

                  <template v-for="(qty, id) in selectedAddons" :key="id">
                    <div v-if="qty > 0" class="bk-summary-extra-row">
                      <span class="text-neutral-500">
                        +
                        {{
                          studioStore.addons.find((a) => a.id === id)?.name
                        }}
                        (x{{ qty }})
                      </span>
                      <span class="font-medium tabular-nums text-neutral-900">
                        +RM{{
                          formatPriceWhole(
                            (studioStore.addons.find((a) => a.id === id)
                              ?.price || 0) * qty,
                          )
                        }}
                      </span>
                    </div>
                  </template>
                </div>
              </template>
            </div>

            <!-- Coupon -->
            <div class="bk-summary-card">
              <div v-if="!validatedCoupon" class="flex gap-2">
                <input
                  v-model="couponCode"
                  type="text"
                  :placeholder="t('haveCoupon')"
                  class="bk-input bk-input--flex bk-coupon-input"
                  @keydown.enter.prevent="handleApplyCoupon"
                />
                <button
                  type="button"
                  class="bk-coupon-apply"
                  :class="
                    couponCode.trim()
                      ? 'bk-coupon-apply--ready'
                      : 'bk-coupon-apply--idle'
                  "
                  :disabled="!couponCode.trim() || isValidatingCoupon"
                  @click="handleApplyCoupon"
                >
                  {{ isValidatingCoupon ? "..." : t("apply") || "Guna" }}
                </button>
              </div>

              <p v-if="couponError" class="mt-2 text-xs text-red-600">
                {{ couponError }}
              </p>

              <div
                v-if="validatedCoupon"
                class="space-y-2 rounded-xl bg-green-50 px-3 py-2.5"
              >
                <div class="flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <Ticket class="h-4 w-4 text-green-700" />
                    <span class="font-medium text-green-700">{{
                      validatedCoupon.code
                    }}</span>
                    <span class="text-sm text-green-600"
                      >(-RM{{ formatPriceWhole(discountAmount) }})</span
                    >
                  </div>
                  <button
                    type="button"
                    :aria-label="validatedCoupon.code"
                    class="rounded-full p-1 text-green-700 transition-colors hover:bg-green-100"
                    @click="removeCoupon"
                  >
                    <X class="h-4 w-4" />
                  </button>
                </div>
                <div
                  v-if="
                    !isCartModeEnabled &&
                    singleModeSlotCount > 1 &&
                    validatedCoupon &&
                    discountAmount > 0
                  "
                  class="text-xs text-green-700"
                >
                  <span class="font-medium">
                    {{ t("appliedToAllSessions") }}
                    {{ singleModeSlotCount }} {{ t("sessions") }}
                  </span>
                </div>
              </div>
            </div>

            <div
              v-if="allowsCustomerPaymentChoice"
              class="space-y-2 rounded-xl border border-neutral-200 bg-white p-3"
            >
              <div class="space-y-0.5">
                <p class="text-sm font-medium text-neutral-900">
                  {{ t("choosePaymentType") }}
                </p>
                <p class="text-xs text-neutral-500">
                  {{ t("choosePaymentTypeDescription") }}
                </p>
              </div>
              <div class="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  class="rounded-xl border px-3 py-2.5 text-left text-sm transition-colors"
                  :class="
                    customerPaymentChoice === 'deposit'
                      ? 'border-[var(--bk-accent)] bg-[var(--bk-accent)]/5'
                      : 'border-neutral-200 hover:border-neutral-300'
                  "
                  @click="customerPaymentChoice = 'deposit'"
                >
                  <span class="font-medium text-neutral-900">{{
                    t("payDeposit")
                  }}</span>
                  <span class="mt-0.5 block text-xs text-neutral-500">
                    {{
                      t("payDepositNowAmount", {
                        amount: formatPriceWhole(effectiveDepositAmount),
                      })
                    }}
                  </span>
                </button>
                <button
                  type="button"
                  class="rounded-xl border px-3 py-2.5 text-left text-sm transition-colors"
                  :class="
                    customerPaymentChoice === 'full'
                      ? 'border-[var(--bk-accent)] bg-[var(--bk-accent)]/5'
                      : 'border-neutral-200 hover:border-neutral-300'
                  "
                  @click="customerPaymentChoice = 'full'"
                >
                  <span class="font-medium text-neutral-900">{{
                    t("payFullPayment")
                  }}</span>
                  <span class="mt-0.5 block text-xs text-neutral-500">
                    {{
                      t("payFullNowAmount", {
                        amount: formatPriceWhole(grandTotal),
                      })
                    }}
                  </span>
                </button>
              </div>
            </div>

            <!-- Amount Summary -->
            <div class="bk-summary-amount">
              <div class="bk-summary-amount-body">
                <h4 class="text-sm font-medium text-neutral-900">
                  {{ t("amountSummary") }}
                </h4>

                <div
                  v-if="singleModeSlotCount > 1"
                  class="space-y-2 rounded-xl bg-neutral-50 px-3 py-3"
                >
                  <p class="text-xs font-medium text-neutral-500">
                    {{ t("sessionsCalculation") }}
                  </p>
                  <div
                    v-if="validatedCoupon && singleModeSlotCount > 1"
                    class="mb-2 border-b border-neutral-200 pb-2"
                  >
                    <p class="mb-1.5 text-xs text-neutral-600">
                      {{ t("sessions") }}:
                    </p>
                    <div class="flex flex-wrap gap-1.5">
                      <span
                        v-for="(slot, idx) in confirmedSlots.length > 0
                          ? confirmedSlots
                          : selectedSlots"
                        :key="idx"
                        class="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs"
                        :class="
                          validatedCoupon && discountAmount > 0
                            ? 'bg-green-100 font-medium text-green-700'
                            : 'bg-neutral-100 text-neutral-600'
                        "
                      >
                        <span>{{ slot.start }} - {{ slot.end }}</span>
                        <Ticket
                          v-if="validatedCoupon && discountAmount > 0"
                          class="h-3 w-3"
                        />
                      </span>
                    </div>
                    <p
                      v-if="validatedCoupon && discountAmount > 0"
                      class="mt-1.5 flex items-center gap-1 text-xs text-green-700"
                    >
                      <Ticket class="h-3 w-3" />
                      {{ t("couponAppliedToAllSessions") }}
                    </p>
                  </div>
                  <template v-if="addonsApplyTo === 'all'">
                    <div class="flex justify-between text-sm">
                      <span class="text-neutral-600">{{
                        t("perSessionWithAddons")
                      }}</span>
                      <span class="font-medium text-neutral-700"
                        >RM{{
                          formatPriceWhole(singleModePerSessionAmount)
                        }}</span
                      >
                    </div>
                    <div class="flex justify-between text-sm">
                      <span class="text-neutral-600">
                        × {{ singleModeSlotCount }} {{ t("sessions") }}
                      </span>
                      <span class="font-medium text-neutral-900"
                        >RM{{
                          formatPriceWhole(
                            singleModePerSessionAmount * singleModeSlotCount,
                          )
                        }}</span
                      >
                    </div>
                  </template>
                  <template v-else>
                    <div class="flex justify-between text-sm">
                      <span class="text-neutral-600">{{
                        t("firstSessionWithAddons")
                      }}</span>
                      <span class="font-medium text-neutral-700"
                        >RM{{ formatPriceWhole(currentItemTotal) }}</span
                      >
                    </div>
                    <div
                      v-if="singleModeSlotCount > 1"
                      class="flex justify-between text-sm"
                    >
                      <span class="text-neutral-600">
                        {{ t("additionalSessionsNoAddons") }}
                        <br />
                        ({{ singleModeSlotCount - 1 }} × RM{{
                          formatPriceWhole(singleModeSessionWithoutAddons)
                        }})
                      </span>
                      <span class="font-medium text-neutral-700"
                        >RM{{
                          formatPriceWhole(
                            singleModeSessionWithoutAddons *
                              (singleModeSlotCount - 1),
                          )
                        }}</span
                      >
                    </div>
                    <div
                      class="flex justify-between border-t border-neutral-100 pt-1 text-sm"
                    >
                      <span class="font-medium text-neutral-600">{{
                        t("sessionsSubtotal")
                      }}</span>
                      <span class="font-medium text-neutral-900"
                        >RM{{
                          formatPriceWhole(subtotalBeforeDiscount)
                        }}</span
                      >
                    </div>
                  </template>
                  <div
                    v-if="
                      validatedCoupon &&
                      discountAmount > 0 &&
                      singleModeSlotCount > 1
                    "
                    class="mt-2 border-t border-neutral-200 pt-2"
                  >
                    <div class="flex justify-between text-sm text-green-700">
                      <span class="flex items-center gap-1">
                        <Ticket class="h-3 w-3" />
                        {{ t("discountPerSession") }}
                      </span>
                      <span class="font-medium">
                        -RM{{
                          formatPriceWhole(
                            Math.floor(discountAmount / singleModeSlotCount),
                          )
                        }}
                      </span>
                    </div>
                    <div
                      class="mt-1 flex justify-between text-sm font-medium text-green-700"
                    >
                      <span>{{ t("totalDiscount") }}</span>
                      <span>-RM{{ formatPriceWhole(discountAmount) }}</span>
                    </div>
                  </div>
                </div>

                <div
                  v-if="validatedCoupon"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">{{
                    t("subtotalBeforeDiscount")
                  }}</span>
                  <span class="font-medium text-neutral-900"
                    >RM{{ formatPriceWhole(subtotalBeforeDiscount) }}</span
                  >
                </div>

                <div
                  v-if="validatedCoupon && discountAmount > 0"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">
                    {{ t("discountApplied") }}
                    ({{ validatedCoupon.code }})
                  </span>
                  <span class="font-medium text-green-600"
                    >-RM{{ formatPriceWhole(discountAmount) }}</span
                  >
                </div>

                <div class="flex justify-between text-sm font-medium">
                  <span class="text-neutral-700">{{
                    t("totalAfterDiscount")
                  }}</span>
                  <span class="text-neutral-900"
                    >RM{{ formatPriceWhole(grandTotal) }}</span
                  >
                </div>

                <template v-if="effectivePaymentType === 'deposit'">
                  <div
                    v-if="singleModeDepositPerSlot.length > 1"
                    class="space-y-1.5 rounded-xl bg-neutral-50 px-3 py-3"
                  >
                    <p class="text-xs font-medium text-neutral-500">
                      {{ t("depositPerSessionBreakdown") }}
                    </p>
                    <div
                      v-for="(dep, idx) in singleModeDepositPerSlot"
                      :key="idx"
                      class="flex justify-between text-sm"
                    >
                      <span class="text-neutral-600">
                        {{ t("sessionNumber", { n: idx + 1 }) }}
                        <span class="text-xs text-neutral-400">
                          ({{
                            (confirmedSlots.length > 0
                              ? confirmedSlots
                              : selectedSlots)[idx]?.start
                          }}-{{
                            (confirmedSlots.length > 0
                              ? confirmedSlots
                              : selectedSlots)[idx]?.end
                          }})
                        </span>
                      </span>
                      <span class="font-medium text-neutral-700">
                        RM{{ formatPriceWhole(dep) }}
                      </span>
                    </div>
                    <div
                      class="mt-1.5 border-t border-neutral-200 pt-1.5"
                    >
                      <div class="flex justify-between text-sm">
                        <span class="font-medium text-neutral-600">{{
                          t("depositPayNow")
                        }}</span>
                        <span class="font-medium text-neutral-900">
                          RM{{ formatPriceWhole(effectiveDepositAmount) }}
                        </span>
                      </div>
                      <p class="mt-1 text-xs text-neutral-500">
                        {{
                          t(
                            depositExplanation.key,
                            depositExplanation.params,
                          )
                        }}
                        <template
                          v-if="
                            depositAmount > 0 &&
                            effectiveDepositAmount < depositAmount
                          "
                        >
                          · {{ t("depositDiscountNote") }}
                        </template>
                      </p>
                    </div>
                  </div>
                  <div v-else>
                    <div class="flex justify-between text-sm">
                      <span class="text-neutral-600">{{
                        t("depositPayNow")
                      }}</span>
                      <span class="font-medium text-neutral-900"
                        >RM{{
                          formatPriceWhole(effectiveDepositAmount)
                        }}</span
                      >
                    </div>
                    <p class="mt-1 text-xs text-neutral-500">
                      {{
                        t(depositExplanation.key, depositExplanation.params)
                      }}
                      <template
                        v-if="
                          depositAmount > 0 &&
                          effectiveDepositAmount < depositAmount
                        "
                      >
                        · {{ t("depositDiscountNote") }}
                      </template>
                    </p>
                  </div>
                  <div class="flex justify-between text-sm">
                    <span class="text-neutral-600">{{
                      t("balancePayAtStudio")
                    }}</span>
                    <span class="font-medium text-neutral-700"
                      >RM{{ formatPriceWhole(effectiveBalance) }}</span
                    >
                  </div>
                </template>

                <div
                  v-if="chipFeeToAdd > 0"
                  class="flex justify-between text-sm"
                >
                  <span class="text-neutral-600">{{ t("chipFee") }}</span>
                  <span class="font-medium text-neutral-900">RM1.00</span>
                </div>
              </div>

              <div class="bk-summary-amount-footer">
                <div class="flex items-center justify-between gap-3">
                  <span class="text-base font-medium text-neutral-900">
                    {{ t("amountToPay") }}
                  </span>
                  <span
                    class="text-xl font-semibold tabular-nums text-neutral-900"
                  >
                    RM{{ formatPriceWhole(amountToPayNow) }}
                  </span>
                </div>
                <p class="mt-1 text-xs leading-relaxed text-neutral-500">
                  {{
                    effectivePaymentType === "deposit"
                      ? t("amountToPayExplanation")
                      : t("fullPaymentExplanation")
                  }}
                </p>
              </div>
            </div>
          </div>
        </Transition>
      </main>
    </div>

    <PoweredBySesifoto class="py-8" />

    <!-- Bottom Action Bar -->
    <div v-if="!bookingClosed" class="bk-sticky-bar">
      <div class="bk-sticky-bar-inner bk-sticky-bar-inner--wide">
          <div v-if="dockTotal > 0" class="flex min-w-0 flex-col">
            <span class="text-xs text-gray-500">
              {{
                isSummaryStep
                  ? t("amountToPay")
                  : isCartModeEnabled && currentStep === 4
                    ? t("cartTotal") || "Cart Total"
                    : t("estimatedTotal")
              }}
            </span>
            <span
              class="origin-left text-lg font-semibold tabular-nums text-gray-900"
              :class="{ 'bk-dock-amount-pulse': dockAmountPulse }"
            >
              RM{{ formatPriceWhole(dockTotal) }}
            </span>
          </div>

          <div
            class="flex items-center gap-2"
            :class="dockTotal > 0 ? 'shrink-0' : 'flex-1'"
          >
            <!-- Cart Indicator (Bottom Bar) -->
            <div
              v-if="isCartModeEnabled && cartItemCount > 0"
              @click="currentStep = 4"
              class="bk-cta-secondary relative cursor-pointer"
            >
              <ShoppingBag class="h-5 w-5" />
              <span
                class="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border-2 border-[var(--bk-card)] bg-[var(--bk-primary)] text-[10px] font-bold text-[var(--bk-primary-fg)]"
                >{{ cartItemCount }}</span
              >
            </div>

            <button
              @click="nextStep"
              :disabled="
                (currentStep === 1 && !selectedTheme) ||
                (currentStep === 2 &&
                  (isMultipleSlotEnabled
                    ? selectedSlots.length === 0
                    : !selectedSlot)) ||
                (isCartModeEnabled &&
                  currentStep === 3 &&
                  (!selectedTheme ||
                    !selectedDate ||
                    (isMultipleSlotEnabled
                      ? selectedSlots.length === 0
                      : !selectedSlot))) ||
                (isCartModeEnabled &&
                  currentStep === 4 &&
                  cartItemCount === 0) ||
                (isCartModeEnabled &&
                  currentStep === 5 &&
                  (!customerInfo.name ||
                    !customerInfo.phone ||
                    !customerInfo.email)) ||
                (isCartModeEnabled && currentStep === 6 && !termsAccepted) ||
                (isCartModeEnabled &&
                  currentStep === 7 &&
                  (cartItemCount === 0 ||
                    !customerInfo.name ||
                    !customerInfo.phone ||
                    !customerInfo.email ||
                    !termsAccepted)) ||
                (!isCartModeEnabled &&
                  currentStep === 4 &&
                  (!customerInfo.name ||
                    !customerInfo.phone ||
                    !customerInfo.email)) ||
                (!isCartModeEnabled && currentStep === 5 && !termsAccepted) ||
                (!isCartModeEnabled &&
                  currentStep === 6 &&
                  (!selectedTheme ||
                    !selectedDate ||
                    (isMultipleSlotEnabled
                      ? selectedSlots.length === 0
                      : !selectedSlot))) ||
                isProcessingPayment ||
                isCreatingHold
              "
              class="bk-cta-primary"
              :class="dockTotal > 0 ? 'bk-cta-primary--inline' : 'flex-1'"
            >
              <span v-if="isProcessingPayment">{{
                t("processingPayment")
              }}</span>
              <span v-else-if="isCreatingHold">
                {{ t("processing") || "Sila tunggu..." }}
              </span>
              <span
                v-else-if="isCartModeEnabled && currentStep === 3"
                >{{ t("addToCart") || "Add to Cart" }}</span
              >
              <span v-else-if="isCartModeEnabled && currentStep === 7">
                {{ t("pay") || "Bayar" }} RM{{
                  formatPriceWhole(amountToPayNow)
                }}
              </span>
              <span v-else-if="!isCartModeEnabled && currentStep === 6">
                {{ t("pay") || "Bayar" }} RM{{
                  formatPriceWhole(amountToPayNow)
                }}
              </span>
              <span v-else>{{ t("next") }}</span>
              <Plus
                v-if="
                  isCartModeEnabled &&
                  currentStep === 3 &&
                  !isProcessingPayment
                "
                class="w-3.5 h-3.5 sm:w-4 sm:h-4"
              />
              <ArrowRight
                v-else-if="!isProcessingPayment"
                class="w-3.5 h-3.5 sm:w-4 sm:h-4"
              />
              <Loader2 v-else class="w-3.5 h-3.5 sm:w-4 sm:h-4 animate-spin" />
            </button>
          </div>
      </div>
    </div>

    <!-- Recovery Dialog (Moved to end for stacking order) -->
    <Transition
      enter-active-class="transition duration-300 ease-out"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="showRecoveryDialog && recoveryState"
        class="fixed inset-0 z-[99] flex items-end justify-center bg-black/40 p-4 sm:items-center"
      >
        <div
          class="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
          role="dialog"
          aria-modal="true"
        >
          <h3 class="text-lg font-semibold text-gray-900">
            {{ t("restoreYourBooking") }}
          </h3>
          <p class="mt-1 text-sm text-gray-500">
            {{ t("restoreBookingMessage") }}
          </p>

          <div
            class="my-5 max-h-60 space-y-2 overflow-y-auto rounded-lg bg-gray-50 px-3 py-3 text-sm text-gray-700"
          >
            <!-- Cart Items Recovery -->
            <template
              v-if="
                recoveryState.cartItems && recoveryState.cartItems.length > 0
              "
            >
              <div class="mb-2 border-b border-gray-200 pb-2 font-medium text-gray-900">
                {{ t("cartItems") }} ({{ recoveryState.cartItems.length }})
              </div>
              <div
                v-for="(item, idx) in recoveryState.cartItems"
                :key="idx"
                class="mb-2 border-b border-gray-100 pb-2 last:mb-0 last:border-0 last:pb-0"
              >
                <div class="font-medium text-gray-900">
                  <template v-if="item.packageId">
                    {{
                      studioStore.packages.find((p) => p.id === item.packageId)
                        ?.name || t("packages")
                    }}
                    <span class="font-normal text-gray-500">
                      · {{ item.packageSequence }}. {{ item.theme.name }}
                    </span>
                  </template>
                  <template v-else>
                    {{ item.theme.name }}
                  </template>
                </div>
                <div class="text-xs text-gray-500 mt-0.5">
                  {{ formatDate(item.date) }} · {{ item.slot.start }} -
                  {{ item.slot.end }}
                </div>
              </div>
            </template>

            <!-- Package wizard recovery -->
            <template v-else-if="recoveryState.packageState?.packageId">
              <div>
                <span class="text-gray-500">{{ t("packages") }}:</span>
                {{ recoveryState.packageState.packageName }}
              </div>
              <div
                v-if="
                  recoveryState.packageState.orderedThemeIds?.length ||
                  recoveryState.selectedTheme
                "
              >
                <span class="text-gray-500">{{ t("packageThemeOf") }}:</span>
                {{
                  t("packageSetOf")
                    .replace(
                      "{n}",
                      String(
                        (recoveryState.packageState.currentSequenceIndex || 0) +
                          1,
                      ),
                    )
                    .replace(
                      "{m}",
                      String(
                        recoveryState.packageState.orderedThemeIds?.length ||
                          1,
                      ),
                    )
                }}
                <template v-if="recoveryState.selectedTheme">
                  · {{ recoveryState.selectedTheme.name }}
                </template>
              </div>
              <div v-if="recoveryState.selectedDate">
                <span class="text-gray-500">{{ t("date") }}:</span>
                {{ formatDate(recoveryState.selectedDate) }}
              </div>
              <div
                v-if="
                  recoveryState.packageState.selectedChain?.chain?.length
                "
              >
                <span class="text-gray-500">{{ t("time") }}:</span>
                {{
                  recoveryState.packageState.selectedChain.chain[0]?.startTime
                }}
                -
                {{
                  recoveryState.packageState.selectedChain.chain[
                    recoveryState.packageState.selectedChain.chain.length - 1
                  ]?.endTime
                }}
              </div>
              <div v-else-if="recoveryState.selectedSlot">
                <span class="text-gray-500">{{ t("time") }}:</span>
                {{ recoveryState.selectedSlot.start }} -
                {{ recoveryState.selectedSlot.end }}
              </div>
            </template>

            <!-- Single Session Recovery -->
            <template v-else>
              <div v-if="recoveryState.selectedTheme">
                <span class="text-gray-500">{{ t("theme") }}:</span>
                {{ recoveryState.selectedTheme.name }}
              </div>
              <div v-if="recoveryState.selectedDate">
                <span class="text-gray-500">{{ t("date") }}:</span>
                {{ formatDate(recoveryState.selectedDate) }}
              </div>
              <div
                v-if="
                  recoveryState.selectedSlots &&
                  recoveryState.selectedSlots.length > 0
                "
              >
                <span class="text-gray-500">{{ t("time") }}:</span>
                {{
                  recoveryState.selectedSlots
                    .map((s) => `${s.start} - ${s.end}`)
                    .join(", ")
                }}
              </div>
              <div
                v-else-if="
                  recoveryState.confirmedSlots &&
                  recoveryState.confirmedSlots.length > 0
                "
              >
                <span class="text-gray-500">{{ t("time") }}:</span>
                {{
                  recoveryState.confirmedSlots
                    .map((s) => `${s.start} - ${s.end}`)
                    .join(", ")
                }}
              </div>
              <div v-else-if="recoveryState.selectedSlot">
                <span class="text-gray-500">{{ t("time") }}:</span>
                {{ recoveryState.selectedSlot.start }} -
                {{ recoveryState.selectedSlot.end }}
              </div>
            </template>
          </div>

          <div class="flex flex-col-reverse gap-2 sm:flex-row">
            <button
              @click="restoreBookingState(recoveryState)"
              :disabled="isRecovering"
              class="bk-cta-primary flex-1 gap-2 disabled:cursor-not-allowed disabled:opacity-70"
            >
              <Loader2 v-if="isRecovering" class="w-4 h-4 animate-spin" />
              {{
                isRecovering ? t("restoring") : `${t("yes")}, ${t("continue")}`
              }}
            </button>
            <button
              @click="dismissRecoveryDialog"
              class="bk-cta-secondary flex-1"
            >
              {{ t("startFresh") }}
            </button>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Session Order dialog (same sheet pattern as restore / add-to-cart) -->
    <Transition
      enter-active-class="transition duration-300 ease-out"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="showSessionOrderDrawer && activePackage && canReorderThemes"
        class="fixed inset-0 z-[99] flex items-end justify-center bg-black/40 p-4 sm:items-center"
        role="dialog"
        aria-modal="true"
        :aria-label="t('packageReorderTitle')"
        @click.self="closeSessionOrderDrawer"
      >
        <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
          <div
            class="mb-4 flex h-10 w-10 items-center justify-center rounded-full bg-gray-100"
          >
            <Layers class="h-5 w-5 text-gray-900" />
          </div>

          <h3 class="text-lg font-semibold text-gray-900">
            {{ t("packageReorderTitle") }}
          </h3>
          <p class="mt-1 text-sm text-gray-500">
            {{ t("packageReorderHint") }}
          </p>

          <p
            v-if="packageAutoReorderNotice"
            class="mt-3 rounded-lg bg-amber-50 px-2.5 py-2 text-xs font-medium text-amber-900"
          >
            {{ t("packageAutoReordered") }}
          </p>

          <div
            class="my-5 max-h-60 space-y-2 overflow-y-auto rounded-lg bg-gray-50 px-3 py-3 text-sm text-gray-700"
          >
            <div
              v-for="(themeId, index) in orderedThemeIds"
              :key="themeId"
              class="flex items-center gap-2 border-b border-gray-100 pb-2 last:border-0 last:pb-0"
            >
              <span
                class="flex size-6 shrink-0 items-center justify-center rounded-full bg-white text-[11px] font-semibold tabular-nums text-gray-500 shadow-sm"
              >
                {{ index + 1 }}
              </span>
              <span class="min-w-0 flex-1 truncate font-medium text-gray-900">
                {{
                  packageThemes.find((t) => t.themeId === themeId)?.name ||
                  themeId
                }}
              </span>
              <button
                type="button"
                class="rounded p-1.5 text-gray-400 transition-colors hover:bg-white hover:text-gray-900 disabled:opacity-30"
                :disabled="index === 0"
                :aria-label="'Move up'"
                @click="onMovePackageTheme(index, -1)"
              >
                <ChevronUp class="h-4 w-4" />
              </button>
              <button
                type="button"
                class="rounded p-1.5 text-gray-400 transition-colors hover:bg-white hover:text-gray-900 disabled:opacity-30"
                :disabled="index === orderedThemeIds.length - 1"
                :aria-label="'Move down'"
                @click="onMovePackageTheme(index, 1)"
              >
                <ChevronDown class="h-4 w-4" />
              </button>
            </div>
          </div>

          <div class="flex flex-col-reverse gap-2 sm:flex-row">
            <button
              type="button"
              class="bk-cta-secondary flex-1"
              @click="closeSessionOrderDrawer"
            >
              {{ t("cancel") }}
            </button>
            <button
              type="button"
              class="bk-cta-primary flex-1"
              @click="confirmSessionOrderDrawer"
            >
              {{ t("packageReorderDone") }}
            </button>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Global Modal Component -->
    <Modal
      :show="modalState.show"
      :title="modalState.title"
      :message="modalState.message"
      :type="modalState.type"
      :confirmText="modalState.confirmText"
      :cancelText="modalState.cancelText"
      :showCancel="modalState.showCancel"
      @confirm="modalState.onConfirm"
      @cancel="modalState.onCancel"
      @close="closeModal"
    />

    <!-- Image Carousel -->
    <ImageCarousel
      :show="galleryState.show"
      :images="galleryState.images"
      :initialIndex="galleryState.initialIndex"
      :title="galleryState.title"
      :description="galleryState.description"
      :meta-items="galleryState.metaItems"
      :includes-label="galleryState.includesLabel"
      :includes-items="galleryState.includesItems"
      @close="closeGallery"
    />
  </div>
</template>

<style scoped>
/* Updated Fonts: Playfair Display & Bricolage Grotesque */
@import url("https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,500;1,600;1,700;1,800;1,900&family=Bricolage+Grotesque:opsz,wght@12..96,200..800&display=swap");

.font-serif {
  font-family: "Playfair Display", serif;
}

/* Hide scrollbar but keep functionality */
.scrollbar-hide::-webkit-scrollbar {
  display: none;
}
.scrollbar-hide {
  -ms-overflow-style: none;
  scrollbar-width: none;
}

@keyframes fade-in {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.animate-fade-in {
  animation: fade-in 0.4s ease-out;
}

.safe-area-bottom {
  padding-bottom: env(safe-area-inset-bottom, 20px);
}

@keyframes ken-burns {
  0% {
    transform: scale(1.05);
  }
  100% {
    transform: scale(1.15);
  }
}

.animate-ken-burns {
  animation: ken-burns 20s linear infinite alternate;
}

@keyframes gradient {
  0% {
    background-position: 0% 50%;
  }
  50% {
    background-position: 100% 50%;
  }
  100% {
    background-position: 0% 50%;
  }
}

.animate-gradient {
  background-size: 200% 200%;
  animation: gradient 3s ease infinite;
}

/* Step Transitions: crisp editorial glide */
.slide-left-enter-active,
.slide-right-enter-active {
  transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.slide-left-leave-active,
.slide-right-leave-active {
  transition: opacity 150ms ease-out, transform 150ms ease-out;
}

.slide-left-enter-from {
  opacity: 0;
  transform: translateX(14px);
}

.slide-left-leave-to {
  opacity: 0;
  transform: translateX(-14px);
}

.slide-right-enter-from {
  opacity: 0;
  transform: translateX(-14px);
}

.slide-right-leave-to {
  opacity: 0;
  transform: translateX(14px);
}

.slide-left-enter-to,
.slide-left-leave-from,
.slide-right-enter-to,
.slide-right-leave-from {
  opacity: 1;
  transform: translateX(0);
}

@media (prefers-reduced-motion: reduce) {
  .slide-left-enter-active,
  .slide-left-leave-active,
  .slide-right-enter-active,
  .slide-right-leave-active {
    transition-duration: 0.01ms !important;
    transform: none !important;
  }
}

/* Prose styling for markdown content (terms & conditions) */
:deep(.bk-terms-prose) {
  @apply text-sm text-neutral-700;
}

:deep(.bk-terms-prose h1) {
  @apply mb-4 mt-5 text-2xl font-bold text-neutral-900 first:mt-0;
}

:deep(.bk-terms-prose h2) {
  @apply mb-3 mt-5 text-xl font-bold text-neutral-900 first:mt-0;
}

:deep(.bk-terms-prose h3) {
  @apply mb-2 mt-5 text-lg font-semibold text-neutral-900 first:mt-0;
}

:deep(.bk-terms-prose p) {
  @apply my-3 leading-relaxed text-neutral-700;
}

:deep(.bk-terms-prose ul) {
  @apply my-3 ml-6 list-disc;
}

:deep(.bk-terms-prose ol) {
  @apply my-3 ml-6 list-decimal;
}

:deep(.bk-terms-prose li) {
  @apply my-1 leading-relaxed text-neutral-700;
}

:deep(.bk-terms-prose strong) {
  @apply font-semibold text-neutral-900;
}

:deep(.bk-terms-prose code) {
  @apply rounded bg-gray-100 px-1 py-0.5 text-xs;
}

:deep(.bk-terms-prose hr) {
  @apply my-6 border-gray-200;
}

:deep(.bk-terms-prose a) {
  @apply text-gray-900 underline;
}
</style>
