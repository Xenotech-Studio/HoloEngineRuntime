import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createWorker } from '../src/utils/depthWorker.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function loadRuntimeMathHarness() {
  const webglSrc = read('../src/core/utils/webgl.js').replace(/export /g, '');
  const camSrc = read('../src/core/utils/Camera.js').replace(/^import .*;$/gm, '').replace(/export /g, '');
  const raySrc = read('../src/utils/raycasting.js').replace(/^import .*;$/gm, '').replace(/export /g, '');
  const orbitSrc = read('../src/hooks/useOrbitCameraControl.js');
  const start = orbitSrc.indexOf('const DEFAULT_FOCUS_DURATION_MS');
  const end = orbitSrc.indexOf('export function useOrbitCameraControl');
  assert.ok(start >= 0 && end > start);
  const orbitHelpers = orbitSrc.slice(start, end).replace(/export /g, '');

  const ctx = vm.createContext({});
  vm.runInContext(
    `${webglSrc}\n${camSrc}\n${raySrc}\n${orbitHelpers}\n` +
    `this.Camera = Camera;\n` +
    `this.createTransformMatrix = createTransformMatrix;\n` +
    `this.invert4 = invert4;\n` +
    `this.clientPointToRay = clientPointToRay;\n` +
    `this.transformPointByMatrix = transformPointByMatrix;\n` +
    `this.transformRayByMatrix = transformRayByMatrix;\n` +
    `this.computeOrbitFocusGoal = computeOrbitFocusGoal;\n` +
    `this.stepOrbitFocusTransition = stepOrbitFocusTransition;`,
    ctx,
  );
  return ctx;
}

test('computeOrbitFocusGoal updates orbit distance to forward depth and yields pure lateral camera translation', () => {
  const { computeOrbitFocusGoal, stepOrbitFocusTransition } = loadRuntimeMathHarness();

  const camPos = [0, 0, -5];
  const forward = [0, 0, 1];
  const hit = [1.5, -0.75, -1.0]; // depth along forward = 4.0, lateral offset = (1.5, -0.75)

  const goal = computeOrbitFocusGoal(camPos, forward, hit, 0.1);
  assert.ok(goal);
  assert.equal(goal.orbitRadius, 4.0);
  assert.deepEqual([...goal.target], [1.5, -0.75, -1.0]);
  assert.deepEqual([...goal.startPos], [0, 0, -5]);
  assert.deepEqual([...goal.endPos], [1.5, -0.75, -5]);

  // Displacement is strictly orthogonal to camera forward (zero unintended forward/back jump)
  const disp = [goal.endPos[0] - goal.startPos[0], goal.endPos[1] - goal.startPos[1], goal.endPos[2] - goal.startPos[2]];
  const alongForward = disp[0] * forward[0] + disp[1] * forward[1] + disp[2] * forward[2];
  assert.ok(Math.abs(alongForward) < 1e-12);

  // Smooth cubic ease-out transition progresses monotonically with zero frame-0 jump and exact final orbit lock
  const tr = { ...goal, elapsedMs: 0, durationMs: 280 };
  const s0 = stepOrbitFocusTransition(tr, 0);
  assert.deepEqual([...s0.position], [...goal.startPos]);
  assert.equal(s0.done, false);

  const sMid = stepOrbitFocusTransition({ ...tr, elapsedMs: 0 }, 0.14); // 50% time -> 87.5% ease-out
  assert.equal(sMid.done, false);
  assert.ok(sMid.position[0] > 0 && sMid.position[0] < 1.5);
  assert.ok(Math.abs(sMid.position[0] - 1.5 * 0.875) < 1e-9);
  assert.equal(sMid.position[2], -5);

  const sEnd = stepOrbitFocusTransition({ ...tr, elapsedMs: 200 }, 0.1);
  assert.equal(sEnd.done, true);
  assert.deepEqual([...sEnd.position], [...goal.endPos]);
  // Stable orbit invariant restored at completion: endPos + forward * orbitRadius == target
  const reconTarget = [
    sEnd.position[0] + forward[0] * goal.orbitRadius,
    sEnd.position[1] + forward[1] * goal.orbitRadius,
    sEnd.position[2] + forward[2] * goal.orbitRadius,
  ];
  assert.deepEqual(reconTarget, [...goal.target]);
});

test('clientPointToRay maps CSS pointer accurately across 3x SSAA and scaled canvas rects', () => {
  const { Camera, clientPointToRay } = loadRuntimeMathHarness();
  const cam = new Camera({
    position: [0, 0, -4],
    yawRad: Math.PI,
    pitchRad: 0,
    forwardHorizontalRef: [0, 0, -1],
    worldUp: [0, 1, 0],
    width: 2400,
    height: 1800,
    targetVerticalFOV: 60,
  });

  // Canvas rendered at 2400x1800 (3x SSAA) displayed inside a 400x300 zoomed xyflow node at offset (120, 80)
  const canvas = {
    width: 2400,
    height: 1800,
    getBoundingClientRect: () => ({ left: 120, top: 80, width: 400, height: 300 }),
  };

  // Center of displayed canvas -> must produce ray straight along +Z
  const center = clientPointToRay(canvas, 320, 230, cam.viewMatrix, cam.projectionMatrix);
  assert.ok(center);
  assert.equal(center.scaleX, 6);
  assert.equal(center.scaleY, 6);
  assert.ok(Math.abs(center.ray.direction[0]) < 1e-6);
  assert.ok(Math.abs(center.ray.direction[1]) < 1e-6);
  assert.ok(center.ray.direction[2] > 0.999999);

  // Outside canvas bounds -> null (protects UI overlays / outside clicks)
  assert.equal(clientPointToRay(canvas, 50, 230, cam.viewMatrix, cam.projectionMatrix), null);
  assert.equal(clientPointToRay(canvas, 600, 230, cam.viewMatrix, cam.projectionMatrix), null);
});

test('depthWorker pickRay hits nearest static & motion-evolved Gaussian and returns null on miss', () => {
  const { createTransformMatrix, invert4, transformRayByMatrix, transformPointByMatrix } = loadRuntimeMathHarness();
  const replies = [];
  const self = { postMessage: (m) => replies.push(m) };
  const origMC = globalThis.MessageChannel;
  globalThis.MessageChannel = undefined;
  try {
    createWorker(self);
  } finally {
    globalThis.MessageChannel = origMC;
  }

  // Two Gaussians: #0 moves in X with time (motion_0 = +2.0, trbfCenter = 0.0); #1 static at (0, 0, 5)
  const positions = new Float32Array([
    0.0, 0.0, 2.0,
    0.0, 0.0, 5.0,
  ]);
  const motion = new Float32Array(2 * 9);
  motion[0] = 2.0;
  const trbfCenter = new Float32Array([0.0, 0.0]);
  self.onmessage({
    data: {
      sortData: { positions, motion, trbfCenter, vertexCount: 2, hasMotion: true, timeStart: 0, timeSpan: 1 },
    },
  });

  // At t=0: Gaussian #0 is at (0,0,2), closer than #1 at (0,0,5) -> must pick #0
  self.onmessage({
    data: {
      pickRay: { requestId: 'r1', origin: [0, 0, 0], direction: [0, 0, 1], tanHalfAngle: 0.01, minRadius: 0.01, minT: 0.1, time: 0.0 },
    },
  });
  assert.equal(replies.at(-1).pickResult.requestId, 'r1');
  assert.equal(replies.at(-1).pickResult.hit.index, 0);
  assert.deepEqual(replies.at(-1).pickResult.hit.position, [0, 0, 2]);

  // At t=0.5: Gaussian #0 moved to (1,0,2) off-axis, so ray along (0,0,1) hits #1 at (0,0,5)
  self.onmessage({
    data: {
      pickRay: { requestId: 'r2', origin: [0, 0, 0], direction: [0, 0, 1], tanHalfAngle: 0.01, minRadius: 0.01, minT: 0.1, time: 0.5 },
    },
  });
  assert.equal(replies.at(-1).pickResult.hit.index, 1);
  assert.deepEqual(replies.at(-1).pickResult.hit.position, [0, 0, 5]);

  // Ray pointed at empty space -> hit === null
  self.onmessage({
    data: {
      pickRay: { requestId: 'r3', origin: [0, 0, 0], direction: [0, 1, 0], tanHalfAngle: 0.01, minRadius: 0.01, minT: 0.1, time: 0.5 },
    },
  });
  assert.equal(replies.at(-1).pickResult.hit, null);

  // Verify model-matrix ray roundtrip helper
  const model = createTransformMatrix([10, -2, 3], [0, 0, 0], [1, 1, 1]);
  const inv = invert4(model);
  const localRay = transformRayByMatrix({ origin: [10, -2, 0], direction: [0, 0, 1] }, inv);
  assert.deepEqual([...localRay.origin].map(v => Math.round(v * 1e6) / 1e6), [0, 0, -3]);
  const worldHit = transformPointByMatrix([0, 0, 2], model);
  assert.deepEqual([...worldHit].map(v => Math.round(v * 1e6) / 1e6), [10, -2, 5]);
});
