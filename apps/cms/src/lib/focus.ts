export interface FocusCandidate {
  readonly isConnected: boolean;
  readonly disabled?: boolean;
  getClientRects(): DOMRectList | ArrayLike<unknown>;
  focus(options?: { preventScroll?: boolean }): void;
}

export function isUsableFocusTarget(
  candidate: FocusCandidate | null | undefined,
): candidate is FocusCandidate {
  if (!candidate || !candidate.isConnected) return false;
  if (candidate.disabled) return false;
  try {
    if (candidate.getClientRects().length === 0) return false;
  } catch {
    return false;
  }
  return true;
}

export function resolveFocusTarget(
  origin: FocusCandidate | null | undefined,
  fallback: FocusCandidate | null | undefined,
): FocusCandidate | null {
  if (isUsableFocusTarget(origin)) return origin;
  if (isUsableFocusTarget(fallback)) return fallback;
  return null;
}

export function restoreFocus(
  target: FocusCandidate | null | undefined,
): boolean {
  if (!isUsableFocusTarget(target)) return false;
  target.focus({ preventScroll: true });
  return true;
}

export function nextTrapIndex(
  count: number,
  activeIndex: number,
  shiftKey: boolean,
): number | null {
  if (count <= 0) return null;
  if (shiftKey) return activeIndex <= 0 ? count - 1 : activeIndex - 1;
  return activeIndex < 0 || activeIndex >= count - 1 ? 0 : activeIndex + 1;
}

export function trapsFocus(
  count: number,
  activeIndex: number,
  shiftKey: boolean,
): boolean {
  if (count <= 0) return false;
  if (shiftKey) return activeIndex <= 0;
  return activeIndex < 0 || activeIndex >= count - 1;
}
