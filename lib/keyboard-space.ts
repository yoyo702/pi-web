/** Less than this is rounding, or a bar of the browser. */
const MIN_KEYBOARD_PX = 24;

/**
 * How much of the window the on-screen keyboard leaves out of sight, above and
 * below what is visible. Browsers do not change the window for it, only the
 * visual viewport, and iPhones also move that down to where the field is.
 * Zooming with two fingers makes the visual viewport smaller as well, by exactly
 * its scale, and moves it; `previousTop` stays then.
 */
export function keyboardSpace(windowHeight: number, { height, offsetTop, scale }: Pick<VisualViewport, "height" | "offsetTop" | "scale">, previousTop: number): { top: number; bottom: number } {
  const keyboard = windowHeight - height * scale;
  if (keyboard < MIN_KEYBOARD_PX) return { top: 0, bottom: 0 };
  const top = Math.min(keyboard, Math.max(0, Math.abs(scale - 1) > .01 ? previousTop : offsetTop));
  return { top, bottom: keyboard - top };
}
