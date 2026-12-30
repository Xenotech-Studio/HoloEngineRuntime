import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadArrowHelpers() {
  const src = readFileSync(new URL('../src/hooks/useOrbitCameraControl.js', import.meta.url), 'utf8');
  const start = src.indexOf('const DEFAULT_FOCUS_DURATION_MS');
  const end = src.indexOf('export function useOrbitCameraControl');
  assert.ok(start >= 0 && end > start);
  const slice = src.slice(start, end).replace(/export /g, '');
  const ctx = vm.createContext({});
  vm.runInContext(
    `${slice}\nthis.stepOrbitForwardBackward = stepOrbitForwardBackward;\n` +
    `this.DEFAULT_MIN_ORBIT_RADIUS = DEFAULT_MIN_ORBIT_RADIUS;\n` +
    `this.DEFAULT_MAX_ORBIT_RADIUS = DEFAULT_MAX_ORBIT_RADIUS;`,
    ctx,
  );
  return ctx;
}

test('ArrowUp shrinks orbit distance first while locking target, then pushes camera+target smoothly across minOrbitRadius', () => {
  const { stepOrbitForwardBackward, DEFAULT_MIN_ORBIT_RADIUS } = loadArrowHelpers();
  assert.equal(DEFAULT_MIN_ORBIT_RADIUS, 0.6);

  // Start at z = -2.0 looking +Z with target at z = 0.0 (distance = 2.0)
  let pos = [0, 0, -2.0];
  let target = [0, 0, 0.0];
  let dist = 2.0;
  const fwd = [0, 0, 1];

  // Phase 1: shrink above threshold (2.0 -> 1.5 -> 0.8) — target MUST remain strictly locked!
  for (const step of [0.5, 0.7]) {
    const res = stepOrbitForwardBackward({ position: pos, target, forward: fwd, distance: dist, step, minOrbitRadius: 0.6 });
    assert.equal(res.targetMoved, false);
    assert.deepEqual([...res.target], [0, 0, 0]);
    assert.ok(Math.abs(res.distance - (dist - step)) < 1e-12);
    assert.ok(Math.abs(res.position[2] - (pos[2] + step)) < 1e-12);
    pos = [...res.position]; target = [...res.target]; dist = res.distance;
  }
  assert.ok(Math.abs(dist - 0.8) < 1e-12);
  assert.ok(Math.abs(pos[2] - (-0.8)) < 1e-12);

  // Phase 2: single frame crossing threshold (0.8 -> 0.6 with step = 0.5 -> shrink=0.2, push=0.3)
  const cross = stepOrbitForwardBackward({ position: pos, target, forward: fwd, distance: dist, step: 0.5, minOrbitRadius: 0.6 });
  assert.equal(cross.targetMoved, true);
  assert.ok(Math.abs(cross.distance - 0.6) < 1e-12);
  assert.ok(Math.abs(cross.position[2] - (-0.3)) < 1e-12);
  assert.ok(Math.abs(cross.target[2] - 0.3) < 1e-12);
  // Orbit invariant preserved exactly across threshold
  assert.ok(Math.abs((cross.position[2] + cross.distance) - cross.target[2]) < 1e-12);

  // Phase 3: continued ArrowUp below/at threshold -> distance holds 0.6, camera & target move together
  const pushed = stepOrbitForwardBackward({ position: [...cross.position], target: [...cross.target], forward: fwd, distance: cross.distance, step: 0.4, minOrbitRadius: 0.6 });
  assert.equal(pushed.targetMoved, true);
  assert.ok(Math.abs(pushed.distance - 0.6) < 1e-12);
  assert.ok(Math.abs(pushed.position[2] - 0.1) < 1e-12);
  assert.ok(Math.abs(pushed.target[2] - 0.7) < 1e-12);
});

test('ArrowUp starting closer than minOrbitRadius (e.g. after close double-click) never snaps distance up', () => {
  const { stepOrbitForwardBackward } = loadArrowHelpers();
  // User double-clicked a close point at distance 0.25 (< 0.6)
  const res = stepOrbitForwardBackward({
    position: [0, 0, -0.25],
    target: [0, 0, 0],
    forward: [0, 0, 1],
    distance: 0.25,
    step: 0.1,
    minOrbitRadius: 0.6,
  });
  assert.ok(Math.abs(res.distance - 0.25) < 1e-12, 'Must preserve close distance 0.25 without snapping to 0.6');
  assert.ok(Math.abs(res.position[2] - (-0.15)) < 1e-12);
  assert.ok(Math.abs(res.target[2] - 0.10) < 1e-12);
});

test('ArrowDown grows orbit distance reversibly keeping target locked until maxOrbitRadius, then pulls both together', () => {
  const { stepOrbitForwardBackward, DEFAULT_MAX_ORBIT_RADIUS } = loadArrowHelpers();
  assert.equal(DEFAULT_MAX_ORBIT_RADIUS, 100);

  // Pull back from distance 0.6 -> target stays fixed at [0, 0, 0.7], distance grows to 2.6
  const back1 = stepOrbitForwardBackward({
    position: [0, 0, 0.1],
    target: [0, 0, 0.7],
    forward: [0, 0, 1],
    distance: 0.6,
    step: -2.0,
    minOrbitRadius: 0.6,
    maxOrbitRadius: 100,
  });
  assert.equal(back1.targetMoved, false);
  assert.ok(Math.abs(back1.distance - 2.6) < 1e-12);
  assert.ok(Math.abs(back1.position[2] - (-1.9)) < 1e-12);
  assert.ok(Math.abs(back1.target[2] - 0.7) < 1e-12);

  // Crossing maxOrbitRadius=100 smoothly (distance=99.5, step=-1.5 -> grow=0.5, pull=1.0)
  const backMax = stepOrbitForwardBackward({
    position: [0, 0, -99.5],
    target: [0, 0, 0],
    forward: [0, 0, 1],
    distance: 99.5,
    step: -1.5,
    minOrbitRadius: 0.6,
    maxOrbitRadius: 100,
  });
  assert.equal(backMax.targetMoved, true);
  assert.ok(Math.abs(backMax.distance - 100) < 1e-12);
  assert.ok(Math.abs(backMax.position[2] - (-101.0)) < 1e-12);
  assert.ok(Math.abs(backMax.target[2] - (-1.0)) < 1e-12);
  assert.ok(Math.abs((backMax.position[2] + backMax.distance) - backMax.target[2]) < 1e-12);
});

test('Frame-rate independence: 10 small steps equal 1 large step of same total travel across threshold', () => {
  const { stepOrbitForwardBackward } = loadArrowHelpers();
  const fwd = [0.6, 0, 0.8]; // unit diagonal
  const startPos = [0, 0, 0];
  const startDist = 1.0;
  const startTarget = [0.6, 0, 0.8];
  const totalStep = 1.0; // crosses minOrbitRadius=0.6 cleanly (shrink=0.4, push=0.6)

  const big = stepOrbitForwardBackward({ position: startPos, target: startTarget, forward: fwd, distance: startDist, step: totalStep, minOrbitRadius: 0.6 });

  let pos = [...startPos], target = [...startTarget], dist = startDist;
  for (let i = 0; i < 10; i++) {
    const r = stepOrbitForwardBackward({ position: pos, target, forward: fwd, distance: dist, step: totalStep / 10, minOrbitRadius: 0.6 });
    pos = [...r.position]; target = [...r.target]; dist = r.distance;
  }

  assert.ok(Math.abs(dist - big.distance) < 1e-12);
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(pos[k] - big.position[k]) < 1e-12);
    assert.ok(Math.abs(target[k] - big.target[k]) < 1e-12);
  }
});
