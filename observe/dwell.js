// Continuous-preview dwell gate.
//
// Full-column reading is only offered after a column's *current draft* has
// been presented continuously for `duration` milliseconds. A brief brush past
// the reading window therefore cannot unlock the full read.
//
// The clock is injected through the `at` arguments so the state machine is
// deterministic in unit tests; the desk session drives it with the delivery
// trace clock and arms real timers for the deadline.
//
// Interruptions that break the current spell discard its partial time:
//   * the column leaves the reading window (intersection becomes false),
//   * a reader surface (the pocket digest or another reading dialog) covers
//     the window,
// after which the next presentation starts a fresh spell.
//
// Credit is bound to a content draft token. Replacing the manuscript at the
// same slot (draft A -> draft B) resets the slot entirely: time earned by A
// never counts towards B. Once a draft has qualified, its eligibility stays
// with that draft even if the reader scrolls away afterwards.

export const READ_DWELL_MS = 1200;
export const DEFAULT_DWELL_MS = READ_DWELL_MS;
export const DWELL_MS = READ_DWELL_MS;
export const FULL_READ_DWELL_MS = READ_DWELL_MS;
export const MIN_CONTINUOUS_VISIBLE_MS = READ_DWELL_MS;

function freshSlot(token) {
  return {
    token,
    shown: false,
    since: null,
    qualified: false,
    qualifiedAt: null,
  };
}

export class DwellTracker {
  constructor(options = {}) {
    this.duration = Number.isFinite(options.duration) && options.duration > 0
      ? options.duration
      : READ_DWELL_MS;
    this.slots = new Map();
  }

  slot(key) {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = freshSlot(null);
      this.slots.set(key, slot);
    }
    return slot;
  }

  // Bind the content draft currently rendered at `key`. A different token
  // replaces the slot and discards every timing fact from the previous draft.
  // Returns true when the draft changed.
  bind(key, token) {
    const current = this.slots.get(key);
    if (current && current.token === token) {
      return false;
    }
    this.slots.set(key, freshSlot(token));
    return true;
  }

  // Report the effective presentation state: geometrically visible and not
  // covered by an overlay. `at` is a monotonic logical clock in milliseconds.
  // Returns the transition kind so callers can arm or cancel a deadline timer.
  present(key, shown, at) {
    const slot = this.slot(key);
    const wasShown = slot.shown;
    slot.shown = Boolean(shown);
    if (shown && !wasShown) {
      slot.since = at;
      if (!slot.qualified) {
        slot.qualifiedAt = null;
      }
      return { started: true, interrupted: false };
    }
    if (!shown && wasShown) {
      slot.since = null;
      if (!slot.qualified) {
        slot.qualifiedAt = null;
      }
      return { started: false, interrupted: true };
    }
    return { started: false, interrupted: false };
  }

  // Advance the logical clock and qualify every active spell that has now
  // lasted at least `duration`. Returns the keys that qualified on this call.
  advance(at) {
    const ready = [];
    for (const [key, slot] of this.slots) {
      if (!slot.qualified && slot.shown && slot.since !== null &&
          at - slot.since >= this.duration) {
        slot.qualified = true;
        slot.qualifiedAt = at;
        ready.push(key);
      }
    }
    return ready;
  }

  qualified(key) {
    return Boolean(this.slots.get(key)?.qualified);
  }

  state(key) {
    const slot = this.slots.get(key);
    return slot ? { ...slot } : null;
  }

  clear() {
    this.slots.clear();
  }
}

// Descriptive aliases used by the desk wiring and by callers that prefer the
// "watch" / "gate" vocabulary.
export class DwellWatch extends DwellTracker {}
export class DwellGate extends DwellTracker {}
