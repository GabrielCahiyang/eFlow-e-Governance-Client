/** Capture the opener before an activation-triggered dialog moves keyboard focus. */
export function focusActivatedButton(target: EventTarget | null): void {
  if (!(target instanceof Element)) return;
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(hover: none), (pointer: coarse)").matches
  ) {
    return;
  }
  const button = target.closest('button, [role="button"]');
  if (
    !(button instanceof HTMLElement) ||
    button.matches(':disabled, [aria-disabled="true"]') ||
    button.closest("[inert]")
  )
    return;
  button.focus({ preventScroll: true });
}
