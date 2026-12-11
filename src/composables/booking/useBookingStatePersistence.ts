import type { BookingPersistedState } from "./types";

const BOOKING_STATE_KEY = "booking_state";

/**
 * Debounced localStorage persistence for the public booking wizard.
 */
export function useBookingStatePersistence(debounceMs = 400) {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingState: BookingPersistedState | null | undefined = undefined;

  function writeState(state: BookingPersistedState | null) {
    try {
      if (!state) {
        localStorage.removeItem(BOOKING_STATE_KEY);
        return;
      }
      localStorage.setItem(BOOKING_STATE_KEY, JSON.stringify(state));
    } catch (error) {
      console.error("Failed to save booking state:", error);
    }
  }

  function clearBookingState() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    pendingState = undefined;
    try {
      localStorage.removeItem(BOOKING_STATE_KEY);
    } catch (error) {
      console.error("Failed to clear booking state:", error);
    }
  }

  function readBookingState(): BookingPersistedState | null {
    try {
      const raw = localStorage.getItem(BOOKING_STATE_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as BookingPersistedState;
    } catch (error) {
      console.error("Failed to read booking state:", error);
      return null;
    }
  }

  function scheduleSave(state: BookingPersistedState | null) {
    if (saveTimer) clearTimeout(saveTimer);
    pendingState = state;

    saveTimer = setTimeout(() => {
      saveTimer = null;
      const toWrite = pendingState;
      pendingState = undefined;
      if (toWrite !== undefined) {
        writeState(toWrite);
      }
    }, debounceMs);
  }

  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (pendingState !== undefined) {
      const toWrite = pendingState;
      pendingState = undefined;
      writeState(toWrite);
    }
  }

  function disposePersistence() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    pendingState = undefined;
  }

  return {
    BOOKING_STATE_KEY,
    clearBookingState,
    readBookingState,
    scheduleSave,
    flushSave,
    disposePersistence,
  };
}
