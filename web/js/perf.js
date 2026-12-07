// What the speed of the app is like on real devices (durations only, see timing.js): how long the start takes and how smooth scrolling a chat is.
// Weak devices (little memory or few cores) are counted separately, so a slow phone does not hide behind fast ones.
import { measure } from './timing.js';

export const weakDevice = () => (navigator.deviceMemory && navigator.deviceMemory <= 2) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || false;

const both = (kind, ms) => { measure(kind, ms); if (weakDevice()) measure(`${kind}_slow`, ms); };

let started = false;
/** The app drew its first screen: time since the page was asked for (the launch animation is not part of it: the list is already there under it). */
export function markStart() {
  if (started) return;
  started = true;
  both('start', performance.now());
}

/** While the person scrolls this list, the time of each frame is sampled; at the end of a scroll the slowest 5% (p95) is reported. */
export function watchScroll(el) {
  let raf = 0; let last = 0; let quiet = 0; let frames = [];
  const finish = () => {
    cancelAnimationFrame(raf); raf = 0;
    if (frames.length >= 15) { frames.sort((a, b) => a - b); both('scroll', frames[Math.floor(frames.length * 0.95)]); }
    frames = [];
  };
  const tick = (now) => {
    if (last) frames.push(now - last);
    last = now;
    if (frames.length > 600) { finish(); return; }
    raf = requestAnimationFrame(tick);
  };
  el.addEventListener('scroll', () => {
    if (document.visibilityState !== 'visible') return;
    if (!raf) { last = 0; frames = []; raf = requestAnimationFrame(tick); }
    clearTimeout(quiet);
    quiet = setTimeout(finish, 180);
  }, { passive: true });
}
