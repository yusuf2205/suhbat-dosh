import test from 'node:test';
import assert from 'node:assert/strict';
import { fitSize, panLimits, rubber, zoomAt, pinch, shouldDismiss, shouldSwitch, dimOf, isDoubleTap, flight } from '../web/js/viewermath.js';

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} != ${b}`);

test('fitSize fits into the box', () => {
  assert.deepEqual(fitSize(2000, 1000, 400, 400), { w: 400, h: 200 });
  const s = fitSize(500, 1000, 400, 400); near(s.w, 200); near(s.h, 400);
});

test('panLimits: none when the picture is smaller than the box, grows with the scale', () => {
  assert.deepEqual(panLimits(1, 400, 200, 400, 400), { x: 0, y: 0 });
  assert.deepEqual(panLimits(3, 400, 200, 400, 400), { x: 400, y: 100 });
});

test('rubber: free inside the limit, a third of the way past it', () => {
  assert.equal(rubber(50, 100), 50);
  near(rubber(200, 100), 100 + 100 * 0.35);
  near(rubber(-200, 100), -100 - 100 * 0.35);
});

test('zoomAt keeps the point under the finger in place', () => {
  const s = zoomAt({ scale: 1, tx: 0, ty: 0 }, 2.5, 100, -60);
  near(s.scale, 2.5);
  // the point (100,-60) of the screen was image point p; after zooming it must still be at (100,-60)
  near(100 - s.tx, (100 - 0) * 2.5); near(-60 - s.ty, (-60 - 0) * 2.5);
  assert.equal(zoomAt({ scale: 7, tx: 0, ty: 0 }, 5, 0, 0).scale, 8);
  assert.equal(zoomAt({ scale: 1, tx: 0, ty: 0 }, 0.2, 0, 0).scale, 1);
});

test('pinch follows the middle of the fingers', () => {
  const s = pinch({ scale: 1, tx: 0, ty: 0 }, 100, { x: 10, y: 10 }, 200, { x: 30, y: 10 });
  near(s.scale, 2);
  near(s.tx, 30 - 10 * 2); near(s.ty, 10 - 10 * 2);
  assert.ok(pinch({ scale: 1, tx: 0, ty: 0 }, 100, { x: 0, y: 0 }, 10, { x: 0, y: 0 }).scale >= 0.6);
});

test('dismiss and page turn: far enough or quick enough', () => {
  assert.equal(shouldDismiss(30, 0.1, 800), false);
  assert.equal(shouldDismiss(150, 0, 800), true);
  assert.equal(shouldDismiss(40, 0.9, 800), true);
  assert.equal(shouldSwitch(40, 0.1, 400), false);
  assert.equal(shouldSwitch(120, 0, 400), true);
  assert.equal(shouldSwitch(-50, -0.8, 400), true);
});

test('dimOf fades the background and never below a little', () => {
  assert.equal(dimOf(0, 800), 1);
  assert.ok(dimOf(200, 800) < 1 && dimOf(200, 800) > 0.15);
  assert.equal(dimOf(5000, 800), 0.15);
});

test('double tap: soon and near', () => {
  assert.equal(isDoubleTap(null, 100, 0, 0), false);
  assert.equal(isDoubleTap({ t: 0, x: 10, y: 10 }, 200, 14, 12), true);
  assert.equal(isDoubleTap({ t: 0, x: 10, y: 10 }, 500, 14, 12), false);
  assert.equal(isDoubleTap({ t: 0, x: 10, y: 10 }, 200, 100, 12), false);
});

test('flight: a square thumbnail grows into a wide picture', () => {
  const f = flight({ x: 0, y: 0, w: 100, h: 100 }, { x: 0, y: 200, w: 400, h: 200 });
  near(f.s, 0.5);                      // cover: the short side of the thumbnail meets the short side of the picture
  near(f.dx, 50 - 200); near(f.dy, 50 - 300);
  near(f.cropX, (400 - 100 / 0.5) / 2); near(f.cropY, 0);
});
