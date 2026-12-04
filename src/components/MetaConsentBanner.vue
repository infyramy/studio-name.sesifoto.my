<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute } from "vue-router";
import { useStudioStore } from "@/stores/studio";
import {
  enableMetaPixel,
  getMetaConsent,
  setMetaConsent,
  trackMeta,
} from "@/lib/meta-pixel";
import { ref } from "vue";

const studioStore = useStudioStore();
const route = useRoute();
const consent = ref(getMetaConsent());

const pixelId = computed(
  () => studioStore.websiteSettings?.metaPixelId || null,
);
const showBanner = computed(() => Boolean(pixelId.value) && consent.value === null);

function apply() {
  if (!pixelId.value || consent.value !== "granted") return;
  enableMetaPixel(pixelId.value);
  trackMeta("PageView");
  if (route.name === "booking") {
    trackMeta("ViewContent", { content_name: "Booking" });
  }
}

watch(pixelId, apply, { immediate: true });
watch(
  () => route.fullPath,
  () => apply(),
);

function choose(value: "granted" | "denied") {
  setMetaConsent(value);
  consent.value = value;
  if (value === "granted") apply();
}
</script>

<template>
  <div
    v-if="showBanner"
    class="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-lg flex-col gap-3 rounded-xl border bg-white p-4 text-sm text-neutral-900 shadow-lg sm:flex-row sm:items-center"
    role="dialog"
    aria-label="Tracking consent"
  >
    <p class="flex-1 leading-relaxed">
      This studio uses Meta to measure bookings from its ads. Allow tracking
      only if you are fine with that.
    </p>
    <div class="flex shrink-0 gap-2">
      <button
        type="button"
        class="rounded-lg border px-3 py-2"
        @click="choose('denied')"
      >
        Decline
      </button>
      <button
        type="button"
        class="rounded-lg bg-neutral-900 px-3 py-2 text-white"
        @click="choose('granted')"
      >
        Allow
      </button>
    </div>
  </div>
</template>
