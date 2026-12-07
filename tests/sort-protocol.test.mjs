import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

function workerHarness(moving = false, forceZeroMotionMath = false) {
  const messages = [], tasks = [];
  const self = { postMessage: (m, transfer = []) => messages.push(structuredClone(m, { transfer })) };
  let source = readFileSync(new URL('../src/utils/depthWorker.js', import.meta.url), 'utf8');
  if (forceZeroMotionMath) source = source.replace('&& hasMotion && motion', '&& motion');
  vm.runInNewContext(source.slice(0, source.indexOf('export function createDepthWorker')) + '\ncreateWorker(self);', {
    self, Float32Array, Uint32Array, Int32Array, Math, Date, setTimeout: fn => tasks.push(fn),
  });
  const texture = new Float32Array(32);
  texture[0] = 1; texture[2] = 2; texture[16] = -1; texture[18] = -2;
  if (moving) new Uint32Array(texture.buffer)[8] = 0x3c00;
  self.onmessage({ data: { texture, vertexCount: 2 } });
  let id = 0;
  return {
    messages,
    request(angle, time = 0.5) {
      const view = [1,0,Math.sin(angle),0, 0,1,0,0, 0,0,Math.cos(angle),0, 0,0,0,1];
      const snapshot = { requestId: ++id, view, time };
      self.onmessage({ data: { view, time, snapshot } });
      while (tasks.length) tasks.shift()();
      return messages.at(-1);
    },
  };
}

test('frozen time: tiny rotations accumulate against last actual sort', () => {
  for (const moving of [false, true]) {
    const w = workerHarness(moving);
    assert.ok(w.request(0).depthIndex);
    for (let i = 1; i <= 5; i++) assert.equal(w.request(i * 0.002).depthIndex, undefined);
    const result = w.request(0.012);
    assert.ok(result.depthIndex);
    assert.equal(result.requestId, 7);
    assert.equal(result.snapshot.view[2], Math.sin(0.012));
    assert.equal(result.time, 0.5);
    assert.equal(w.messages.filter(m => m.depthIndex).length, 2);
  }
});

test('static time changes acknowledge same order; moving geometry sorts new time', () => {
  const stationary = workerHarness();
  const first = stationary.request(0);
  const next = stationary.request(0, 0.8);
  assert.equal(next.orderId, first.orderId);
  assert.equal(next.depthIndex, undefined);
  assert.equal(next.snapshot.time, 0.8);
  const moving = workerHarness(true);
  moving.request(0);
  assert.ok(moving.request(0, 0.8).depthIndex);
});

export function loadPipeline() {
  const source = readFileSync(new URL('../src/core/utils/holoRP.js', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/export /g, '');
  const identity4 = () => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  const context = { identity4, multiply4: (a,b) => a.map((_,i) => {
    const r=i%4, c=Math.floor(i/4); return [0,1,2,3].reduce((sum,k)=>sum+a[k*4+r]*b[c*4+k],0);
  }) };
  vm.createContext(context);
  vm.runInContext(source + '\nthis.Pipeline = HoloRP;', context);
  return { ...context, identity4 };
}

test('two passes and multiple views send one snapshot per object per frame', () => {
  const { Pipeline, identity4 } = loadPipeline();
  const sent = [], drawn = [];
  let modelReads = 0;
  const pipeline = Object.create(Pipeline.prototype);
  pipeline.gl = new Proxy({}, { get: () => () => {} });
  pipeline._frameSnapshots = new Map();
  pipeline._frameTargetTime = 0.3;
  pipeline._singleView = true;
  pipeline.depthWritePassEnabled = true;
  pipeline._renderSplat = (obj, model) => drawn.push(model);
  const object = { getModelMatrix: () => { modelReads++; return identity4(); }, worker: { postMessage: m => sent.push(m) } };
  const viewInfo = { viewport: { width: 100, height: 100 }, fx: 80, fy: 80 };
  const render = () => pipeline._renderGSObjects([object], identity4(), identity4(), null, {}, {}, {}, viewInfo, true);
  render(); render();
  assert.equal(sent.length, 1);
  assert.equal(modelReads, 1);
  assert.equal(drawn.length, 4);
  assert.equal(sent[0].snapshot.time, 0.3);
  assert.ok(drawn.every(model => model === drawn[0]));
  pipeline._frameSnapshots = new Map();
  render();
  assert.equal(sent.length, 1, 'identical frame must not create a result/invalidation loop');
});

export function handlerHarness() {
  const source = readFileSync(new URL('../src/utils/splatObjectLoader.js', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/export /g, '');
  const targetObject = {}, uploads = [], returned = [];
  const gl = { bindBuffer() {}, bufferData: (_, indices) => uploads.push([...indices]), getError: () => 0, NO_ERROR: 0 };
  const context = { getGLErrorName() {}, Uint32Array };
  vm.createContext(context);
  vm.runInContext(source + '\nthis.handler = createStandardWorkerMessageHandler;', context);
  const handler = context.handler({ gl, indexBuffer: {}, targetObject });
  return { targetObject, uploads, returned,
    send: data => handler({ data, target: { postMessage: (m, transfer) => returned.push(structuredClone(m, { transfer })) } }),
    flush: () => targetObject.flushSortResult?.(),
  };
}

test('indices and snapshot commit as one version; incompatible reuse is rejected', () => {
  const h = handlerHarness();
  const snapshot = { requestId: 1, time: 0.2, view: [1] };
  h.send({ snapshot, requestId: 1, orderId: 1, depthIndex: new Uint32Array([1,0]), vertexCount: 2 });
  h.flush();
  assert.equal(h.targetObject.acceptedSort.snapshot, snapshot);
  h.send({ snapshot: { requestId: 2, time: 0.9 }, requestId: 2, orderId: 99 });
  h.flush();
  assert.equal(h.targetObject.acceptedSort.snapshot, snapshot);
  h.send({ snapshot: { requestId: 3, time: 0.7 }, requestId: 3, orderId: 1 });
  h.flush();
  assert.equal(h.targetObject.acceptedSort.snapshot.time, 0.7);
  assert.equal(h.uploads.length, 1);
});

test('static motion bypass produces the same indices as zero-coefficient polynomial', () => {
  const fast = workerHarness(false), original = workerHarness(false, true);
  for (const [angle, time] of [[0, 0], [0.02, 0.5], [1, 1], [2, -100], [3, 100]]) {
    assert.deepEqual([...fast.request(angle, time).depthIndex], [...original.request(angle, time).depthIndex]);
  }
});

test('burst coalesces to one upload; superseded and stale buffers return immediately', () => {
  const h = handlerHarness();
  const result = id => ({ snapshot: { requestId: id, time: id / 10, view: [id] },
    requestId: id, orderId: id, vertexCount: 2, depthIndex: new Uint32Array([id, 0]) });
  h.send(result(1)); h.send(result(2)); h.send(result(3));
  assert.equal(h.uploads.length, 0);
  assert.equal(h.returned.length, 2);
  h.send({ requestId: 4, orderId: 3, vertexCount: 2, snapshot: { requestId: 4, time: 0.4, view: [4] } });
  h.flush(); h.flush();
  assert.deepEqual(h.uploads, [[3, 0]]);
  assert.equal(h.targetObject.acceptedSort.snapshot.requestId, 4);
  assert.equal(h.targetObject.acceptedSort.orderId, 3);
  assert.equal(h.returned.length, 3);
  h.send(result(2)); h.flush();
  assert.equal(h.returned.length, 4);
  assert.equal(h.uploads.length, 1);
});

test('color-only early exit cannot leak into mixed or depth-consuming passes', () => {
  const { Pipeline, identity4 } = loadPipeline();
  const values = [], masks = [];
  const pipeline = Object.create(Pipeline.prototype);
  pipeline.gl = new Proxy({ uniform1i: (name, value) => { if (name === 'colorOnly') values.push(value); },
    stencilMask: value => masks.push(value) }, { get: (target, key) => target[key] || (() => {}) });
  pipeline._frameSnapshots = new Map(); pipeline._frameTargetTime = 0.5;
  pipeline._singleView = true; pipeline.colorOnlyPass = true;
  pipeline._renderSplat = () => {};
  const object = { getModelMatrix: identity4 };
  pipeline.objects = new Map([['gs', object]]);
  const draw = () => pipeline._renderGSObjects([object], identity4(), identity4(), null, {},
    { colorOnlyPass: 'colorOnly' }, {}, { viewport: { width: 100, height: 100 } }, true);
  pipeline.depthWritePassEnabled = false; draw();
  pipeline.depthWritePassEnabled = true; draw();
  pipeline.depthWritePassEnabled = false; pipeline.objects.set('mesh', {}); draw();
  assert.deepEqual(values, [1, 0, 0]);
  assert.deepEqual(masks, [0, 255, 255]);
});

test('recreated render objects keep monotonically increasing worker-owned request IDs', () => {
  const { Pipeline, identity4 } = loadPipeline();
  const pipeline = Object.create(Pipeline.prototype);
  pipeline.gl = new Proxy({}, { get: () => () => {} });
  pipeline._singleView = true; pipeline._renderSplat = () => {};
  const owner = {}, sent = [];
  const worker = { postMessage: message => sent.push(message) };
  const draw = time => {
    pipeline._frameTargetTime = time; pipeline._frameSnapshots = new Map();
    pipeline._renderGSObjects([{ sortSource: owner, worker, getModelMatrix: identity4 }],
      identity4(), identity4(), null, {}, {}, {}, { viewport: { width: 100, height: 100 } }, true);
  };
  draw(0.2); draw(0.3);
  assert.deepEqual(sent.map(message => message.snapshot.requestId), [1, 2]);
});

test('both Gaussian passes use the current geometry while indices and 4D time wait together', () => {
  const { Pipeline, identity4 } = loadPipeline();
  const loader = handlerHarness();
  const owner = loader.targetObject;
  owner._nextSortRequestId = 1;
  const targetTime = 0.8;
  const acceptedTime = 0.2;
  const changed = (index, value) => Object.assign(identity4(), { [index]: value });
  const oldView = changed(12, -2);
  const view = changed(12, -5);
  const projection = changed(0, 2);
  const model = changed(13, 4);
  const sent = [], draws = [];
  const state = {};
  const pipeline = Object.create(Pipeline.prototype);
  const record = (name, ...value) => { state[name] = value; };
  pipeline.gl = new Proxy({
    uniformMatrix4fv: (name, _, value) => record(name, ...value),
    uniform2f: record, uniform1f: record, uniform1i: record,
  }, { get: (target, key) => target[key] || (() => {}) });
  pipeline.depthWritePassEnabled = true;
  pipeline._singleView = true;
  pipeline._frameTargetTime = targetTime;
  pipeline._renderSplat = (rendered, currentModel) => {
    if (rendered.sortSource.ready) draws.push({ ...state, model: [...currentModel] });
  };
  const object = {
    sortSource: owner, getModelMatrix: () => model,
    worker: { postMessage: message => sent.push(message) },
  };
  const uniforms = Object.fromEntries(['view', 'projection', 'focal', 'viewport', 'time', 'depthWriteOnly']
    .map(name => [name, name]));
  const draw = (is4DGS = true) => {
    pipeline._frameSnapshots = new Map();
    pipeline._renderGSObjects([object], view, projection, null, {}, uniforms, {},
      { viewport: { width: 180, height: 110 }, fx: 90, fy: 55 }, is4DGS);
  };
  draw();
  assert.equal(draws.length, 0, 'preserve first-sort readiness');

  const old = { requestId: 1, time: acceptedTime, view: oldView,
    projection: identity4(), model: identity4(), width: 100, height: 100, fx: 50, fy: 50 };
  loader.send({ requestId: 1, snapshot: old, orderId: 1, depthIndex: new Uint32Array([1, 0]), vertexCount: 2 });
  draw();
  assert.deepEqual(loader.uploads, [[1, 0]]);
  assert.deepEqual(draws, [0, 1].map(depthWriteOnly => ({
    view, projection, focal: [90, 55], viewport: [180, 110],
    time: [acceptedTime], depthWriteOnly: [depthWriteOnly], model,
  })));

  const request = sent.at(-1).snapshot;
  loader.send({ requestId: request.requestId, snapshot: request, orderId: 2,
    depthIndex: new Uint32Array([0, 1]), vertexCount: 2 });
  draw();
  assert.deepEqual(loader.uploads, [[1, 0], [0, 1]]);
  assert.deepEqual(draws.slice(-2).map(pass => pass.time[0]), [targetTime, targetTime]);
  // A late result must not restore either old indices or their associated time.
  loader.send({ requestId: 1, snapshot: old, orderId: 1, depthIndex: new Uint32Array([1, 0]), vertexCount: 2 });
  draw();
  assert.equal(loader.uploads.length, 2);
  assert.deepEqual(draws.slice(-2).map(pass => pass.time[0]), [targetTime, targetTime]);
  assert.ok(draws.every(pass => pass.view[12] === view[12]));

  delete state.time;
  draw(false);
  assert.ok(draws.slice(-2).every(pass => !Object.hasOwn(pass, 'time')));

  // A replacement model has its own worker owner, buffer and readiness.
  const replacement = handlerHarness();
  object.sortSource = replacement.targetObject;
  const previousDraws = draws.length;
  loader.send({ requestId: 10, snapshot: { ...old, requestId: 10 }, orderId: 3,
    depthIndex: new Uint32Array([1, 0]), vertexCount: 2 });
  draw();
  assert.equal(draws.length, previousDraws);
  assert.equal(replacement.uploads.length, 0);
  assert.equal(sent.at(-1).snapshot.requestId, 1);
});
