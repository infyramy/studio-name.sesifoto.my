import type { Theme } from "@/types";
import type { PackageSessionDraft } from "./usePackageBookingWizard";

export interface CartHold {
  holdId: string;
  sessionId: string;
  studioId: string;
  themeId: string;
  date: string;
  startTime: string;
  endTime: string;
  expiresAt: string;
  createdAt: string;
}

export interface BookingCartItem {
  id: string;
  theme: Theme;
  date: string;
  slot: any;
  pax: number;
  addons: Record<string, number>;
  total: number;
  dateInfo?: any;
  hold?: CartHold;
  specialPricing?: {
    message: string;
    amount: number;
  };
  packageId?: string;
  bookingGroupId?: string;
  packageSequence?: number;
  durationOptionId?: string;
}

export interface BookingPersistedPackageState {
  packageId: string;
  packageName: string;
  bookingGroupId: string | null;
  currentSequenceIndex: number;
  completedSessions: PackageSessionDraft[];
  orderedThemeIds: string[];
  orderConfirmed: boolean;
  selectedChain: {
    startTime: string;
    chain: Array<{
      themeId: string;
      sequence: number;
      startTime: string;
      endTime: string;
      hold?: CartHold;
    }>;
  } | null;
}

export interface BookingPersistedState {
  mode: "cart" | "single";
  sessionId: string;
  studioSlug: string;
  selectedTheme: Theme | null;
  selectedDurationOptionId: string | null;
  selectedDate: string | null;
  selectedSlot: any;
  selectedSlots: any[];
  confirmedSlot: any;
  confirmedSlots: any[];
  paxCount: number;
  selectedAddons: Record<string, number>;
  addonsApplyTo: "all" | "firstOnly";
  cartItems: BookingCartItem[];
  customerInfo: {
    name: string;
    phone: string;
    email: string;
    notes: string;
  };
  currentStep: number;
  termsAccepted: boolean;
  savedAt: string;
  /** Package wizard mid-flow (not only cart package items) */
  packageState?: BookingPersistedPackageState | null;
}
