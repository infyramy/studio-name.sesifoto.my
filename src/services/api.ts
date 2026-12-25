import { ofetch } from "ofetch";
import type {
  Studio,
  Theme,
  Addon,
  WorkingHours,
  BlackoutDate,
  PricingRule,
  TimeSlot,
  DateSlotInfo,
  BookingRequest,
  Booking,
  Coupon,
  WebsiteSettings,
  BatchBookingRequest,
  BatchBookingItem,
  BookingPackage,
} from "@/types";
import { getStudioSlugFromSubdomain } from "@/utils/slug";
import { sanitizeExternalHttpUrl } from "@/utils/url";

// API base URL - uses environment variable or defaults to localhost
const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:3000";

// Create ofetch instance with base config (disable auto-retry to avoid duplicate POSTs)
const apiFetch = ofetch.create({
  baseURL: API_BASE,
  headers: {
    "Content-Type": "application/json",
  },
  retry: 0,
});

// Helper to get studio slug (sync; custom domain slug cached in sessionStorage)
const getStudioSlug = (): string => {
  const slug = getStudioSlugFromSubdomain();
  if (slug) {
    return slug;
  }

  return "demo-studio";
};

// Transform backend response to frontend types
const transformStudio = (data: any): Studio => ({
  id: data.id,
  slug: data.slug,
  name: data.name,
  owner_name: data.name, // Not provided by public API
  whatsapp: data.whatsapp || "",
  email: data.email || "",
  ssm: data.ssm,
  instagram: data.instagram,
  facebook: data.facebook,
  tiktok: data.tiktok,
  pinterest: data.pinterest,
  threads: data.threads,
  address: data.address || "",
  maps_link: data.mapsLink || "",
  logo_url: data.logoUrl || "",
  description: data.description || "",
  brand_color: data.brandColor,
  default_language: data.defaultLanguage as "BM" | "EN",
  timezone: data.timezone,
  currency: data.currency,
  status: "active",
  settings: {
    cart_mode_enabled: false,
    cart_hold_duration: 10,
    deposit_percentage: 50,
    payment_type: "deposit",
    booking_window_start: null,
    booking_window_end: null,
    booking_open: true,
    buffer_minutes: 15,
    auto_cutoff_hours: 0,
    chip_fee_mode: "absorbed",
  },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
});

const transformTheme = (data: any): Theme => ({
  id: data.id,
  studio_id: "", // Will be set by caller
  name: data.name,
  description_short: data.descriptionShort || "",
  description_long: data.descriptionLong || "",
  images: data.images || [],
  popular: Boolean(data.popular ?? data.isPopular),
  base_price: data.basePrice,
  base_pax: data.basePax,
  pax_by_duration: Boolean(data.paxByDuration),
  extra_pax_price: data.extraPaxPrice || 0,
  duration_minutes: data.durationMinutes,
  buffer_minutes: data.bufferMinutes || null,
  strict_max_people: data.strictMaxPeople ?? false,
  max_total_people: data.maxTotalPeople || data.basePax || 1,
  status: "active",
  sort_order: data.sortOrder,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  is_deposit: data.paymentMode === "deposit",
  deposit_amount: data.depositAmount, // Fixed deposit amount in sen
  payment_mode: data.paymentMode, // "deposit" or "full"
  use_custom_availability: data.useCustomAvailability || false,
  available_start_date: data.availableStartDate,
  available_end_date: data.availableEndDate,
  duration_options: Array.isArray(data.durationOptions)
    ? data.durationOptions.map((o: any) => ({
        id: o.id,
        name: o.name ?? null,
        duration_minutes: o.durationMinutes,
        base_price: Number(o.basePrice),
        base_pax: o.basePax != null ? Number(o.basePax) : Number(data.basePax),
        sort_order: o.sortOrder ?? 0,
        is_default: Boolean(o.isDefault),
      }))
    : undefined,
  timing_group_id: data.timingGroupId ?? null,
});

const transformAddon = (data: any): Addon => ({
  id: data.id,
  studio_id: "",
  name: data.name,
  description: data.description,
  price: data.price,
  max_quantity: data.maxQuantity || null,
  addon_type: data.addonType || "quantity", // Map from backend
  status: "active",
  sort_order: data.sortOrder,
  image: data.image,
  created_at: new Date().toISOString(),
});

const transformWorkingHours = (data: any): WorkingHours => ({
  id: `wh-${data.dayOfWeek}`,
  studio_id: "",
  day_of_week: data.dayOfWeek,
  active: data.active,
  start: data.start,
  end: data.end,
  created_at: new Date().toISOString(),
});

const transformBlackoutDate = (data: any): BlackoutDate => ({
  id: `bd-${data.startDate}`,
  studio_id: "",
  title: data.title || "Closed",
  start_date: data.startDate,
  end_date: data.endDate || null,
  reason: data.title || "",
  created_at: new Date().toISOString(),
});

const transformPricingRule = (data: any): PricingRule => ({
  id: `pr-${data.dateRangeStart}`,
  studio_id: "",
  name: data.name || "Special Pricing",
  date_range_start: data.dateRangeStart,
  date_range_end: data.dateRangeEnd,
  rule_type: data.ruleType as "percentage_increase" | "fixed_price",
  value: data.value,
  applies_to_themes: "all",
  status: "active",
  created_at: new Date().toISOString(),
});

const transformDateSlotInfo = (data: any): DateSlotInfo => ({
  date: data.date,
  status: data.status,
  slots_available: data.slotsAvailable,
  slots_total: data.slotsTotal,
  special_pricing_label: data.specialPricingLabel,
});

const transformTimeSlot = (data: any): TimeSlot => ({
  start: data.start,
  end: data.end,
  status: data.available ? "available" : "booked",
  price: data.price,
  is_special_pricing: data.isSpecialPricing,
  special_pricing_label: data.specialPricingLabel,
});

// API Service
export const api = {
  // ===== Studio APIs =====
  async getStudioBySlug(slug: string): Promise<Studio> {
    const data = await apiFetch(`/public/studio/${slug}`);
    const studio = transformStudio(data);

    // Get website settings to update studio settings
    try {
      const settings = await apiFetch(
        `/public/studio/${slug}/website-settings`,
      );
      studio.settings = {
        cart_mode_enabled: settings.cartModeEnabled,
        cart_hold_duration: settings.cartHoldDuration,
        deposit_percentage: 50,
        payment_type: settings.paymentType as "deposit" | "full",
        booking_window_start: settings.bookingWindowStart || null,
        booking_window_end: settings.bookingWindowEnd || null,
        booking_open: settings.bookingOpen,
        buffer_minutes: 15,
        auto_cutoff_hours: 0,
        chip_fee_mode:
          (settings.chipFeeMode as "on_top" | "absorbed") || "absorbed",
      };

      // Apply website settings language if available (takes precedence)
      if (settings.defaultLanguage) {
        studio.default_language = settings.defaultLanguage as "BM" | "EN";
      }
    } catch (e) {
      // Use defaults if settings not found
    }

    return studio;
  },

  // Check if studio exists (lightweight check)
  studioExists(slug: string): boolean {
    // This is sync, so we can't make an API call
    // Return true and let the actual fetch handle errors
    return true;
  },

  async getBookingProtection(): Promise<{ turnstileSiteKey: string | null }> {
    return apiFetch("/public/booking-protection");
  },

  // Get website settings
  async getWebsiteSettings(slug: string): Promise<WebsiteSettings> {
    const data = await apiFetch(`/public/studio/${slug}/website-settings`);
    return {
      bookingOpen: data.bookingOpen,
      defaultLanguage: data.defaultLanguage as "BM" | "EN",
      paymentType: data.paymentType as "deposit" | "full",
      cartModeEnabled: data.cartModeEnabled,
      cartHoldDuration: data.cartHoldDuration,
      allowMultipleSlot: data.allowMultipleSlot,
      allowSingleThemeBooking: data.allowSingleThemeBooking ?? true,
      bookingWindowStart: data.bookingWindowStart,
      bookingWindowEnd: data.bookingWindowEnd,
      chipFeeMode: data.chipFeeMode as "on_top" | "absorbed" | undefined,
    };
  },

  async getLandingPage(
    slug: string,
    pageSlug?: string,
  ): Promise<{
    id: string;
    slug: string;
    title: string;
    type: "studio_booking" | "crm_inquiry" | "general";
    config: Record<string, unknown>;
    isDefault: boolean;
    products: {
      studio: boolean;
      crm: boolean;
      packageCode?: "light" | "essential" | "pro" | null;
    };
    siteStyle?: Record<string, unknown>;
  }> {
    const query = pageSlug ? `?pageSlug=${encodeURIComponent(pageSlug)}` : "";
    return apiFetch(`/public/studio/${slug}/page${query}`);
  },

  async submitLead(
    slug: string,
    payload: {
      contactName: string;
      contactPhone: string;
      contactEmail: string;
      eventDate?: string;
      eventType?: string;
      serviceInterest: "photo" | "video" | "photo_video";
      venue?: string;
      notes?: string;
      referralCode?: string;
    },
  ): Promise<{ id: string }> {
    let referralCode = payload.referralCode;
    if (!referralCode) {
      try {
        referralCode = sessionStorage.getItem("referral_code") || undefined;
      } catch {
        // sessionStorage not available
      }
    }

    return apiFetch(`/public/studio/${slug}/leads`, {
      method: "POST",
      body: {
        ...payload,
        referralCode: referralCode || undefined,
      },
    });
  },

  // ===== Booking Package APIs =====
  async getBookingPackages(slug?: string): Promise<BookingPackage[]> {
    const studioSlug = slug || getStudioSlug();
    const data = await apiFetch(`/public/studio/${studioSlug}/packages`);
    return (data || []).map((pkg: any) => {
      const themes = (pkg.themes || []).map((t: any) => ({
        themeId: t.themeId,
        sequence: t.sequence,
        name: t.name,
        durationMinutes: t.durationMinutes,
        bufferMinutes:
          typeof t.bufferMinutes === "number" ? t.bufferMinutes : undefined,
        basePax: t.basePax,
        images: Array.isArray(t.images) ? t.images : [],
      }));
      const fallbackBasePax =
        themes.length > 0
          ? Math.min(...themes.map((t: { basePax: number }) => t.basePax || 1))
          : 1;
      return {
        id: pkg.id,
        name: pkg.name,
        descriptionShort: pkg.descriptionShort ?? null,
        images: Array.isArray(pkg.images) ? pkg.images : [],
        basePrice: Number(pkg.basePrice) || 0,
        depositAmount:
          pkg.depositAmount != null ? Number(pkg.depositAmount) : null,
        basePax: Number(pkg.basePax) || fallbackBasePax,
        strictMaxPeople: !!pkg.strictMaxPeople,
        maxTotalPeople:
          pkg.maxTotalPeople != null ? Number(pkg.maxTotalPeople) : null,
        extraPaxPrice:
          pkg.extraPaxPrice != null ? Number(pkg.extraPaxPrice) : null,
        timingMode:
          pkg.timingMode === "continuous"
            ? ("continuous" as const)
            : ("separated" as const),
        allowThemeReorder:
          pkg.timingMode === "continuous" ? !!pkg.allowThemeReorder : false,
        sortOrder: pkg.sortOrder ?? 0,
        applySpecialPricing: !!pkg.applySpecialPricing,
        themes,
      };
    });
  },

  async quotePackagePrice(
    packageId: string,
    items: Array<{
      themeId: string;
      bookingDate: string;
      startTime: string;
      endTime: string;
    }>,
  ): Promise<{
    basePrice: number;
    specialPricingApplied: number;
    effectiveBasePrice: number;
    specialPricingLabel: string | null;
  }> {
    const slug = getStudioSlug();
    const data = await apiFetch(
      `/public/studio/${slug}/packages/${packageId}/quote`,
      {
        method: "POST",
        body: { items },
      },
    );
    return {
      basePrice: Number(data?.basePrice ?? 0),
      specialPricingApplied: Number(data?.specialPricingApplied ?? 0),
      effectiveBasePrice: Number(data?.effectiveBasePrice ?? 0),
      specialPricingLabel: data?.specialPricingLabel ?? null,
    };
  },

  async getPackageChainSlots(
    packageId: string,
    date: string,
    themeIds: string[],
    sessionId?: string,
  ): Promise<{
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
    }>;
    themeIds: string[];
    autoReordered: boolean;
  }> {
    const slug = getStudioSlug();
    const data = await apiFetch(
      `/public/studio/${slug}/packages/${packageId}/chain-slots`,
      {
        query: {
          date,
          themeIds: themeIds.join(","),
          ...(sessionId ? { sessionId } : {}),
        },
      },
    );
    return {
      starts: (data?.starts || []).map((row: any) => ({
        startTime: row.startTime,
        available: row.available !== false,
        unavailableReason:
          row.unavailableReason === "occupancy" ||
          row.unavailableReason === "break" ||
          row.unavailableReason === "chain"
            ? row.unavailableReason
            : undefined,
        chain: (row.chain || []).map((seg: any) => ({
          themeId: seg.themeId,
          sequence: seg.sequence,
          startTime: seg.startTime,
          endTime: seg.endTime,
        })),
      })),
      themeIds: Array.isArray(data?.themeIds)
        ? data.themeIds.map(String)
        : [...themeIds],
      autoReordered: !!data?.autoReordered,
    };
  },

  // ===== Theme APIs =====
  async getThemesByStudio(studioId: string): Promise<Theme[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(`/public/studio/${slug}/themes`);
    return data.map((t: any) => ({
      ...transformTheme(t),
      studio_id: studioId,
    }));
  },

  async getThemeById(themeId: string): Promise<Theme | null> {
    // Get all themes and find by ID
    const slug = getStudioSlug();
    try {
      const themes = await apiFetch(`/public/studio/${slug}/themes`);
      const theme = themes.find((t: any) => t.id === themeId);
      return theme ? transformTheme(theme) : null;
    } catch {
      return null;
    }
  },

  // ===== Add-ons APIs =====
  async getAddonsByStudio(
    studioId: string,
    themeId?: string,
  ): Promise<Addon[]> {
    const slug = getStudioSlug();
    const query = themeId ? { themeId } : undefined;
    const data = await apiFetch(`/public/studio/${slug}/addons`, { query });
    return data.map((a: any) => ({
      ...transformAddon(a),
      studio_id: studioId,
    }));
  },

  async getAddonById(addonId: string): Promise<Addon | null> {
    const slug = getStudioSlug();
    try {
      const addons = await apiFetch(`/public/studio/${slug}/addons`);
      const addon = addons.find((a: any) => a.id === addonId);
      return addon ? transformAddon(addon) : null;
    } catch {
      return null;
    }
  },

  // ===== Working Hours APIs =====
  async getWorkingHours(studioId: string): Promise<WorkingHours[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(`/public/studio/${slug}/working-hours`);
    return data.map((wh: any) => ({
      ...transformWorkingHours(wh),
      studio_id: studioId,
    }));
  },

  // ===== Blackout Dates APIs =====
  async getBlackoutDates(studioId: string): Promise<BlackoutDate[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(`/public/studio/${slug}/blackout-dates`);
    return data.map((b: any) => ({
      ...transformBlackoutDate(b),
      studio_id: studioId,
    }));
  },

  // ===== Pricing Rules APIs =====
  async getPricingRules(studioId: string): Promise<PricingRule[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(`/public/studio/${slug}/pricing-rules`);
    return data.map((r: any) => ({
      ...transformPricingRule(r),
      studio_id: studioId,
    }));
  },

  // ===== Terms and Conditions API =====
  async getTerms(): Promise<{
    contentBm?: string;
    contentEn?: string;
    pdfUrl?: string;
  }> {
    const slug = getStudioSlug();
    try {
      const data = await apiFetch(`/public/studio/${slug}/terms`);
      return {
        contentBm: data.contentBm,
        contentEn: data.contentEn,
        pdfUrl: data.pdfUrl,
      };
    } catch {
      return {};
    }
  },

  // ===== Slot Availability APIs =====
  async getAvailableDates(
    studioId: string,
    themeId: string,
    startDate: string,
    endDate: string,
    durationOptionId?: string,
  ): Promise<DateSlotInfo[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(`/public/studio/${slug}/available-dates`, {
      query: {
        themeId,
        startDate,
        endDate,
        ...(durationOptionId ? { durationOptionId } : {}),
      },
    });
    return data.map(transformDateSlotInfo);
  },

  async getAvailableTimeSlots(
    studioId: string,
    themeId: string,
    date: string,
    sessionId?: string,
    durationOptionId?: string,
  ): Promise<TimeSlot[]> {
    const slug = getStudioSlug();
    const data = await apiFetch(
      `/public/studio/${slug}/themes/${themeId}/slots`,
      {
        query: {
          date,
          ...(sessionId ? { sessionId } : {}),
          ...(durationOptionId ? { durationOptionId } : {}),
        },
      },
    );
    return data.map(transformTimeSlot);
  },

  // ===== Coupon APIs =====
  async validateCoupon(
    code: string,
    subtotal: number = 0,
    bookingDates?: string[],
    items?: { bookingDate: string; subtotal: number }[],
  ): Promise<Coupon> {
    const slug = getStudioSlug();
    const body: Record<string, unknown> = { studioSlug: slug, code, subtotal };
    if (items && items.length > 0) {
      body.items = items;
    } else if (bookingDates && bookingDates.length > 0) {
      body.bookingDates = bookingDates;
    }
    const data = await apiFetch("/public/coupons/validate", {
      method: "POST",
      body,
    });

    return {
      id: data.id,
      code: data.code,
      type: data.type as "percentage" | "fixed",
      value: data.value,
      valid_from: null,
      valid_until: null,
      usage_limit: null,
      usage_count: 0,
      min_spend: data.minSpend || null,
      status: "active",
      created_at: new Date().toISOString(),
      discount_amount: data.discountAmount,
      eligible_subtotal: data.eligibleSubtotal,
      eligible_indices: data.eligibleIndices,
    };
  },

  // ===== Booking APIs =====
  async createBooking(request: BookingRequest): Promise<Booking> {
    const slug = getStudioSlug();

    // Get referral code from sessionStorage if available
    let referralCode: string | undefined;
    try {
      referralCode = sessionStorage.getItem("referral_code") || undefined;
    } catch {
      // sessionStorage not available
    }

    const data = await apiFetch("/public/bookings", {
      method: "POST",
      body: {
        studioSlug: slug,
        themeId: request.theme_id,
        bookingDate: request.booking_date,
        startTime: request.start_time,
        endTime: request.end_time,
        paxCount: request.pax_count,
        customerName: request.customer_name,
        customerPhone: request.customer_phone,
        customerEmail: request.customer_email,
        customerNotes: request.customer_notes,
        consentTc: request.consent_tc,
        consentMarketing: request.consent_marketing,
        addons: request.selected_addons.map((a) => ({
          addonId: a.addon_id,
          quantity: a.quantity,
        })),
        couponCode: request.coupon_code,
        discountAmount: request.discount_amount,
        sessionId: request.session_id,
        referralCode: referralCode,
        ...(request.duration_option_id
          ? { durationOptionId: request.duration_option_id }
          : {}),
      },
    });

    // Get theme info
    const theme = await this.getThemeById(request.theme_id);

    return {
      id: data.id,
      studio_id: slug,
      booking_number: data.bookingNumber,
      theme_id: request.theme_id,
      theme: theme!,
      booking_date: data.bookingDate,
      start_time: data.startTime,
      end_time: data.endTime,
      pax_count: request.pax_count,
      customer_name: data.customerName,
      customer_phone: data.customerPhone,
      customer_email: request.customer_email || "",
      customer_notes: request.customer_notes || "",
      consent_tc: request.consent_tc,
      consent_marketing: request.consent_marketing,
      base_price: theme?.base_price || 0,
      extra_pax_fee: 0,
      addons_total: 0,
      special_pricing_applied: 0,
      coupon_code: request.coupon_code,
      discount_amount: request.discount_amount || 0,
      total_amount: data.totalAmount,
      deposit_amount: data.depositAmount,
      balance_amount: data.balanceAmount,
      payment_status: data.paymentStatus as any,
      booking_status: data.bookingStatus as any,
      cart_hold_expires_at: data.cartHoldExpiresAt || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      addons: [],
    };
  },

  async createBatchBooking(request: BatchBookingRequest): Promise<Booking[]> {
    const slug = getStudioSlug();

    const data = await apiFetch(`/public/studio/${slug}/bookings/batch`, {
      method: "POST",
      body: {
        studioSlug: slug,
        customerName: request.customer_name,
        customerPhone: request.customer_phone,
        customerEmail: request.customer_email,
        customerNotes: request.customer_notes,
        consentTc: request.consent_tc,
        consentMarketing: request.consent_marketing,
        sessionId: request.session_id,
        packageId: request.package_id,
        bookingGroupId: request.booking_group_id,
        items: request.items.map((item) => ({
          themeId: item.theme_id,
          bookingDate: item.booking_date,
          startTime: item.start_time,
          endTime: item.end_time,
          paxCount: item.pax_count,
          couponCode: item.coupon_code,
          discountAmount: item.discount_amount,
          referralCode: item.referral_code,
          subtotal: item.subtotal,
          packageSequence: item.package_sequence,
          addons: item.selected_addons.map((a) => ({
            addonId: a.addon_id,
            quantity: a.quantity,
          })),
          ...(item.duration_option_id
            ? { durationOptionId: item.duration_option_id }
            : {}),
        })),
      },
    });

    // Transform and return array of Bookings
    return data.map((bookingData: any) => ({
      id: bookingData.id,
      studio_id: slug,
      booking_number: bookingData.bookingNumber,
      theme_id: bookingData.themeId || "", // Backend might not return themeId but themeName
      theme: {
        id: bookingData.themeId || "",
        name: bookingData.themeName,
        images: bookingData.themeImage ? [bookingData.themeImage] : [],
        // Other fields can be empty or defaulted
      } as any,
      booking_date: bookingData.bookingDate,
      start_time: bookingData.startTime,
      end_time: bookingData.endTime,
      pax_count: bookingData.paxCount,
      customer_name: bookingData.customerName,
      customer_phone: bookingData.customerPhone,
      customer_email: bookingData.customerEmail,
      customer_notes: bookingData.customerNotes || "",
      consent_tc: true,
      consent_marketing: false,
      base_price: bookingData.basePrice,
      extra_pax_fee: bookingData.extraPaxFee,
      addons_total: bookingData.addonsTotal,
      special_pricing_applied: bookingData.specialPricingApplied,
      coupon_code: bookingData.couponCode,
      discount_amount: bookingData.discountAmount,
      total_amount: bookingData.totalAmount,
      deposit_amount: bookingData.depositAmount,
      balance_amount: bookingData.balanceAmount,
      payment_status: bookingData.paymentStatus as any,
      booking_status: bookingData.bookingStatus as any,
      cart_hold_expires_at: bookingData.cartHoldExpiresAt || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      addons: [],
    }));
  },

  // Get booking by booking number (for success page)
  async verifyBookingPayment(bookingNumberOrId: string): Promise<{
    status: "confirmed" | "failed" | "pending";
    bookingNumber: string;
    paymentStatus: string;
  }> {
    return apiFetch(
      `/public/bookings/${encodeURIComponent(bookingNumberOrId)}/verify-payment`,
      { method: "POST" },
    );
  },

  async getBookingByNumber(bookingNumber: string): Promise<Booking | null> {
    try {
      const data = await apiFetch(`/public/bookings/${bookingNumber}`);

      return {
        id: data.id,
        studio_id: "",
        booking_number: data.bookingNumber,
        theme_id: "",
        theme: {
          id: "",
          studio_id: "",
          name: data.themeName,
          description_short: "",
          description_long: "",
          images: data.themeImage ? [data.themeImage] : [],
          base_price: data.basePrice || 0,
          base_pax: data.basePax || 0,
          extra_pax_price: 0,
          duration_minutes: 0,
          buffer_minutes: null,
          strict_max_people: false,
          max_total_people: 0,
          status: "active",
          sort_order: 0,
          created_at: "",
          updated_at: "",
        },
        booking_date: data.bookingDate,
        start_time: data.startTime,
        end_time: data.endTime,
        pax_count: data.paxCount || 0,
        customer_name: data.customerName,
        customer_phone: data.customerPhone,
        customer_email: "",
        customer_notes: "",
        consent_tc: true,
        consent_marketing: false,
        base_price: data.basePrice || 0,
        extra_pax_fee: data.extraPaxFee || 0,
        addons_total: data.addonsTotal || 0,
        special_pricing_applied: data.specialPricingApplied || 0,
        special_pricing_label: data.specialPricingLabel || null,
        coupon_code: data.couponCode || null,
        discount_amount: data.discountAmount || 0,
        total_amount: data.totalAmount,
        deposit_amount: data.depositAmount,
        balance_amount: data.balanceAmount,
        chip_fee_paid: data.chipFeePaid,
        payment_status: data.paymentStatus as any,
        booking_status: data.bookingStatus as any,
        check_in_token: data.checkInToken,
        cart_hold_expires_at: data.cartHoldExpiresAt || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        addons:
          data.addons?.map((a: any) => ({
            addon: { name: a.name, price: a.price / a.quantity },
            quantity: a.quantity,
            price_at_booking: a.price,
          })) || [],
      };
    } catch {
      return null;
    }
  },

  async getBookingsBatch(ids: string[]): Promise<Booking[]> {
    const cleaned = ids.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length === 0) return [];
    const data = await apiFetch(`/public/bookings/batch`, {
      query: { ids: cleaned.join(",") },
    });
    if (!Array.isArray(data)) return [];
    return data.map((row: any) => ({
      id: row.id,
      studio_id: "",
      booking_number: row.bookingNumber,
      theme_id: "",
      theme: {
        id: "",
        studio_id: "",
        name: row.themeName,
        description_short: "",
        description_long: "",
        images: row.themeImage ? [row.themeImage] : [],
        base_price: row.basePrice || 0,
        base_pax: row.basePax || 0,
        extra_pax_price: 0,
        duration_minutes: 0,
        buffer_minutes: null,
        strict_max_people: false,
        max_total_people: 0,
        status: "active",
        sort_order: 0,
        created_at: "",
        updated_at: "",
      },
      booking_date: row.bookingDate,
      start_time: row.startTime,
      end_time: row.endTime,
      pax_count: row.paxCount || 0,
      customer_name: row.customerName,
      customer_phone: row.customerPhone,
      customer_email: "",
      customer_notes: "",
      consent_tc: true,
      consent_marketing: false,
      base_price: row.basePrice || 0,
      extra_pax_fee: row.extraPaxFee || 0,
      addons_total: row.addonsTotal || 0,
      special_pricing_applied: row.specialPricingApplied || 0,
      special_pricing_label: row.specialPricingLabel || null,
      coupon_code: row.couponCode || null,
      discount_amount: row.discountAmount || 0,
      total_amount: row.totalAmount,
      deposit_amount: row.depositAmount,
      balance_amount: row.balanceAmount,
      chip_fee_paid: row.chipFeePaid,
      payment_status: row.paymentStatus as any,
      booking_status: row.bookingStatus as any,
      check_in_token: row.checkInToken,
      cart_hold_expires_at: row.cartHoldExpiresAt || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      addons:
        row.addons?.map((a: any) => ({
          addon: { name: a.name, price: a.price / a.quantity },
          quantity: a.quantity,
          price_at_booking: a.price,
        })) || [],
      package_id: row.packageId || null,
      package_name: row.packageName || null,
      package_timing_mode:
        row.packageTimingMode === "continuous" ||
        row.packageTimingMode === "separated"
          ? row.packageTimingMode
          : null,
      package_sequence: row.packageSequence ?? null,
      booking_group_id: row.bookingGroupId || null,
    }));
  },

  // Lookup booking by booking number and phone scoped to current studio
  async lookupBooking(
    bookingNumber: string,
    phone: string,
    studioSlug?: string,
  ): Promise<Booking | null> {
    try {
      const slug = studioSlug?.trim() || getStudioSlug();
      const data = await apiFetch(
        `/public/studio/${encodeURIComponent(slug)}/bookings/lookup?bookingNumber=${encodeURIComponent(
          bookingNumber,
        )}&phone=${encodeURIComponent(phone)}`,
      );

      return {
        id: data.id,
        studio_id: "",
        booking_number: data.bookingNumber,
        theme_id: "",
        theme: {
          id: "",
          studio_id: "",
          name: data.themeName,
          description_short: "",
          description_long: "",
          images: data.themeImage ? [data.themeImage] : [],
          base_price: data.basePrice || 0,
          base_pax: data.basePax || 0,
          extra_pax_price: 0,
          duration_minutes: 0,
          buffer_minutes: null,
          strict_max_people: false,
          max_total_people: 0,
          status: "active",
          sort_order: 0,
          created_at: "",
          updated_at: "",
        },
        booking_date: data.bookingDate,
        start_time: data.startTime,
        end_time: data.endTime,
        pax_count: data.paxCount || 0,
        customer_name: data.customerName,
        customer_phone: data.customerPhone,
        customer_email: data.customerEmail || "",
        customer_notes: data.customerNotes || "",
        consent_tc: true,
        consent_marketing: false,
        base_price: data.basePrice || 0,
        extra_pax_fee: data.extraPaxFee || 0,
        addons_total: data.addonsTotal || 0,
        special_pricing_applied: data.specialPricingApplied || 0,
        special_pricing_label: data.specialPricingLabel || null,
        coupon_code: data.couponCode || null,
        discount_amount: data.discountAmount || 0,
        total_amount: data.totalAmount,
        deposit_amount: data.depositAmount,
        balance_amount: data.balanceAmount,
        chip_fee_paid: data.chipFeePaid,
        payment_status: data.paymentStatus as any,
        booking_status: data.bookingStatus as any,
        check_in_token: data.checkInToken,
        photos_link: sanitizeExternalHttpUrl(data.photosLink),
        cart_hold_expires_at: data.cartHoldExpiresAt || null,
        created_at: data.createdAt || new Date().toISOString(),
        updated_at: new Date().toISOString(),
        addons:
          data.addons?.map((a: any) => ({
            addon: { name: a.name, price: a.price / a.quantity },
            quantity: a.quantity,
            price_at_booking: a.price,
          })) || [],
        package_id: data.packageId || null,
        package_name: data.packageName || null,
        package_timing_mode:
          data.packageTimingMode === "continuous" ||
          data.packageTimingMode === "separated"
            ? data.packageTimingMode
            : null,
        package_sequence: data.packageSequence ?? null,
        booking_group_id: data.bookingGroupId || null,
        package_sessions: Array.isArray(data.packageSessions)
          ? data.packageSessions.map((session: any) => ({
              id: session.id,
              booking_number: session.bookingNumber,
              theme_name: session.themeName,
              booking_date: session.bookingDate,
              start_time: session.startTime,
              end_time: session.endTime,
              package_sequence: session.packageSequence,
              payment_status: session.paymentStatus,
              total_amount: session.totalAmount,
              booking_status: session.bookingStatus,
              photos_link: sanitizeExternalHttpUrl(session.photosLink),
            }))
          : null,
      };
    } catch {
      return null;
    }
  },

  // ===== Payment API =====
  async initiatePayment(
    bookingId: string,
    paymentType: "full" | "deposit" = "deposit",
    additionalBookingIds?: string[],
    amount?: number,
  ): Promise<{
    checkoutUrl: string | null;
    paymentSkipped?: boolean;
    confirmedBookingNumbers?: string[];
  }> {
    const data = await apiFetch(`/public/bookings/${bookingId}/payment`, {
      method: "POST",
      body: {
        paymentType,
        additionalBookingIds,
        amount,
      },
    });
    return {
      checkoutUrl: data.checkoutUrl,
      paymentSkipped: data.paymentSkipped,
      confirmedBookingNumbers: data.confirmedBookingNumbers,
    };
  },

  // ===== Helper Functions =====
  parseTime(time: string): number {
    const parts = (time || "").split(":").map(Number);
    const hours = parts[0] || 0;
    const minutes = parts[1] || 0;
    return hours * 60 + minutes;
  },

  formatTime(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
  },

  // ========================================
  // SLOT HOLDS
  // ========================================

  async createSlotHold(
    themeId: string,
    date: string,
    startTime: string,
    endTime: string,
    sessionId: string,
    turnstileToken?: string,
  ): Promise<{
    holdId: string;
    themeId: string;
    date: string;
    startTime: string;
    endTime: string;
    sessionId: string;
    expiresAt: string;
    createdAt: string;
  }> {
    const slug = getStudioSlug();
    return apiFetch(`/public/studio/${slug}/holds`, {
      method: "POST",
      body: {
        themeId,
        date,
        startTime,
        endTime,
        sessionId,
        ...(turnstileToken ? { turnstileToken } : {}),
      },
    });
  },

  async releaseSlotHold(
    holdId: string,
    sessionId: string,
  ): Promise<{ success: boolean }> {
    const slug = getStudioSlug();
    return apiFetch(
      `/public/studio/${slug}/holds/${holdId}?sessionId=${sessionId}`,
      {
        method: "DELETE",
      },
    );
  },
  async createBatchSlotHold(
    slots: {
      themeId: string;
      date: string;
      startTime: string;
      endTime: string;
    }[],
    sessionId: string,
    turnstileToken?: string,
  ): Promise<
    Array<{
      holdId: string;
      themeId: string;
      date: string;
      startTime: string;
      endTime: string;
      sessionId: string;
      expiresAt: string;
      createdAt: string;
    }>
  > {
    const slug = getStudioSlug();
    return apiFetch(`/public/studio/${slug}/holds/batch`, {
      method: "POST",
      body: {
        sessionId,
        slots,
        ...(turnstileToken ? { turnstileToken } : {}),
      },
    });
  },

  async releaseSessionHolds(sessionId: string): Promise<{ success: boolean }> {
    const slug = getStudioSlug();
    return apiFetch(`/public/studio/${slug}/holds/session/${sessionId}`, {
      method: "DELETE",
    });
  },

  async getSessionHolds(sessionId: string): Promise<
    Array<{
      holdId: string;
      themeId: string;
      date: string;
      startTime: string;
      endTime: string;
      sessionId: string;
      expiresAt: string;
      createdAt: string;
    }>
  > {
    const slug = getStudioSlug();
    return apiFetch(`/public/studio/${slug}/holds?sessionId=${sessionId}`, {
      method: "GET",
    });
  },
};

// Export convenience functions
export const getStudioBySlug = (slug: string) => api.getStudioBySlug(slug);
export const getThemesByStudio = (studioId: string) =>
  api.getThemesByStudio(studioId);
export const getThemeById = (themeId: string) => api.getThemeById(themeId);
export const getAddonsByStudio = (studioId: string, themeId?: string) =>
  api.getAddonsByStudio(studioId, themeId);
export const getAvailableTimeSlots = (
  studioId: string,
  themeId: string,
  date: string,
  sessionId?: string,
  durationOptionId?: string,
) =>
  api.getAvailableTimeSlots(
    studioId,
    themeId,
    date,
    sessionId,
    durationOptionId,
  );
export const getBookingById = async (
  bookingNumber: string,
): Promise<Booking> => {
  const booking = await api.getBookingByNumber(bookingNumber);
  if (!booking) {
    throw new Error("Booking not found");
  }
  return booking;
};

export const lookupBooking = (
  bookingNumber: string,
  phone: string,
  studioSlug?: string,
) => api.lookupBooking(bookingNumber, phone, studioSlug);
