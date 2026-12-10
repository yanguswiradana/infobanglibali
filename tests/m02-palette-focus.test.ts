import { describe, expect, it, vi } from "vitest";
import {
  isUsableFocusTarget,
  nextTrapIndex,
  resolveFocusTarget,
  restoreFocus,
  trapsFocus,
  type FocusCandidate,
} from "../apps/cms/src/lib/focus";

function candidate(
  overrides: Partial<FocusCandidate> & { focus?: () => void } = {},
): FocusCandidate {
  return {
    isConnected: true,
    getClientRects: () => ({ length: 1 }) as DOMRectList,
    focus: () => undefined,
    ...overrides,
  };
}

describe("palette focus restoration", () => {
  it("prefers the originating control", () => {
    const origin = candidate();
    const fallback = candidate();
    expect(resolveFocusTarget(origin, fallback)).toBe(origin);
  });

  it("falls back to the trigger when the origin is gone", () => {
    const fallback = candidate();
    expect(
      resolveFocusTarget(candidate({ isConnected: false }), fallback),
    ).toBe(fallback);
    expect(resolveFocusTarget(null, fallback)).toBe(fallback);
  });

  it("rejects hidden or disabled origins", () => {
    const fallback = candidate();
    expect(resolveFocusTarget(candidate({ disabled: true }), fallback)).toBe(
      fallback,
    );
    expect(
      resolveFocusTarget(
        candidate({ getClientRects: () => ({ length: 0 }) as DOMRectList }),
        fallback,
      ),
    ).toBe(fallback);
  });

  it("returns null when neither target is usable", () => {
    expect(resolveFocusTarget(null, null)).toBeNull();
    expect(
      resolveFocusTarget(
        candidate({ isConnected: false }),
        candidate({ disabled: true }),
      ),
    ).toBeNull();
  });

  it("restores focus with preventScroll and reports success", () => {
    const focus = vi.fn();
    const origin = candidate({ focus });
    expect(restoreFocus(resolveFocusTarget(origin, null))).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(restoreFocus(null)).toBe(false);
  });

  it("treats rect query failures as unusable", () => {
    expect(
      isUsableFocusTarget(
        candidate({
          getClientRects: () => {
            throw new Error("detached");
          },
        }),
      ),
    ).toBe(false);
  });

  it("wraps tab order at modal boundaries", () => {
    expect(nextTrapIndex(0, 0, false)).toBeNull();
    expect(nextTrapIndex(3, 2, false)).toBe(0);
    expect(nextTrapIndex(3, -1, false)).toBe(0);
    expect(nextTrapIndex(3, 1, false)).toBe(2);
    expect(nextTrapIndex(3, 0, true)).toBe(2);
    expect(nextTrapIndex(3, -1, true)).toBe(2);
    expect(nextTrapIndex(3, 2, true)).toBe(1);
  });

  it("intercepts only boundary-crossing tab presses", () => {
    expect(trapsFocus(0, 0, false)).toBe(false);
    expect(trapsFocus(3, 2, false)).toBe(true);
    expect(trapsFocus(3, -1, false)).toBe(true);
    expect(trapsFocus(3, 1, false)).toBe(false);
    expect(trapsFocus(3, 0, true)).toBe(true);
    expect(trapsFocus(3, -1, true)).toBe(true);
    expect(trapsFocus(3, 2, true)).toBe(false);
  });
});
