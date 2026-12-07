// The arithmetic of the picture viewer's gestures, as pure functions (no page needed): the same feel as in Telegram.
// All points are measured from the centre of the stage; the picture is moved by (tx, ty) and then scaled around its own centre.

/** The size the picture takes when it is fitted into the box (object-fit: contain, never enlarged past the box). */
export function fitSize(w, h, boxW, boxH) {
  if (!(w > 0) || !(h > 0) || !(boxW > 0) || !(boxH > 0)) return { w: boxW || 0, h: boxH || 0 };
  const k = Math.min(boxW / w, boxH / h);
  return { w: w * k, h: h * k };
}

/** How far the picture may be moved on each side at this scale so that no empty edge shows inside the box. */
export function panLimits(scale, dispW, dispH, boxW, boxH) {
  return { x: Math.max(0, (dispW * scale - boxW) / 2), y: Math.max(0, (dispH * scale - boxH) / 2) };
}

/** Resistance past a limit: a drag beyond it moves only a part of the way (the rubber band). */
export function rubber(v, limit, k = 0.35) {
  if (v > limit) return limit + (v - limit) * k;
  if (v < -limit) return -limit + (v + limit) * k;
  return v;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Zoom by a factor so that the point under the finger (px, py) stays where it is. */
export function zoomAt(state, factor, px, py, min = 1, max = 8) {
  const scale = clamp(state.scale * factor, min, max);
  const k = scale / state.scale;
  return { scale, tx: px - (px - state.tx) * k, ty: py - (py - state.ty) * k };
}

/** Pinch: the picture follows the two fingers (their middle moves, their distance scales). */
export function pinch(start, dist0, mid0, dist, mid, min = 0.6, max = 8) {
  const scale = clamp(start.scale * (dist / (dist0 || 1)), min, max);
  const k = scale / start.scale;
  return { scale, tx: mid.x - (mid0.x - start.tx) * k, ty: mid.y - (mid0.y - start.ty) * k };
}

/** A drag down or up closes the viewer when it went far enough or was a quick flick. v is in px per ms. */
export function shouldDismiss(dy, v, h) { return Math.abs(dy) > Math.min(140, h * 0.2) || (Math.abs(v) > 0.6 && Math.abs(dy) > 24); }

/** A drag sideways turns the page when it went a quarter of the width or was a quick flick. */
export function shouldSwitch(dx, v, w) { return Math.abs(dx) > w * 0.25 || (Math.abs(v) > 0.45 && Math.abs(dx) > 30); }

/** The dim of the background while the picture is pulled away (1 = full, 0 = clear). */
export function dimOf(dy, h) { return clamp(1 - Math.abs(dy) / (h * 0.55), 0.15, 1); }

/** A tap is a double tap when it comes soon after the previous one and close to it. */
export function isDoubleTap(prev, now, x, y, gap = 300, dist = 32) {
  return !!prev && now - prev.t < gap && Math.hypot(x - prev.x, y - prev.y) < dist;
}

/** The start of the opening flight: where a picture of the chat (cover-cropped to `from`) has to begin so that it grows into `to`. */
export function flight(from, to) {
  const s = Math.max(from.w / to.w, from.h / to.h);
  const dx = from.x + from.w / 2 - (to.x + to.w / 2);
  const dy = from.y + from.h / 2 - (to.y + to.h / 2);
  const cropX = Math.max(0, (to.w - from.w / s) / 2);
  const cropY = Math.max(0, (to.h - from.h / s) / 2);
  return { s, dx, dy, cropX, cropY };
}
