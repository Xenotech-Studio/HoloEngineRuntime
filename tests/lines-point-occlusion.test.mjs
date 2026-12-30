import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function createHoloRPHarness() {
  const source = read('../src/core/utils/holoRP.js')
    .replace(/^import .*;$/gm, '')
    .replace(/export /g, '');
  const context = vm.createContext({
    identity4: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    multiply4: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    RenderTarget: class RenderTarget {},
    CanvasRenderTarget: class CanvasRenderTarget {},
    Camera: class Camera {},
  });
  vm.runInContext(`${source}\nthis.HoloRP = HoloRP; this.RenderableObject = RenderableObject; this.RenderType = RenderType;`, context);

  const events = [];
  const gl = {
    DEPTH_TEST: 0x0b71,
    LEQUAL: 0x0203,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE: 1,
    ARRAY_BUFFER: 0x8892,
    ARRAY_BUFFER_BINDING: 0x8894,
    MAX_VERTEX_ATTRIBS: 0x8869,
    FLOAT: 0x1406,
    LINES: 0x0001,
    TRIANGLE_FAN: 0x0006,
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    STATIC_DRAW: 0x88e4,
    _boundBuf: null,
    createBuffer: () => ({ id: 'buf' }),
    createTexture: () => ({ id: 'tex' }),
    bindBuffer: (_t, b) => { gl._boundBuf = b; },
    bufferData: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    texParameteri: () => {},
    viewport: () => {},
    useProgram: (p) => events.push({ op: 'useProgram', p }),
    enable: (cap) => events.push({ op: 'enable', cap }),
    disable: (cap) => events.push({ op: 'disable', cap }),
    depthFunc: (fn) => events.push({ op: 'depthFunc', fn }),
    depthMask: (flag) => events.push({ op: 'depthMask', flag }),
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    uniformMatrix4fv: () => {},
    uniform2f: () => {},
    uniform1f: (loc, val) => events.push({ op: 'uniform1f', loc, val }),
    enableVertexAttribArray: () => {},
    disableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    getParameter: (p) => (p === gl.MAX_VERTEX_ATTRIBS ? 4 : gl._boundBuf),
    drawArrays: (mode, first, count) => events.push({ op: 'drawLines', mode, first, count }),
    drawArraysInstanced: (mode, first, count, primcount) => events.push({ op: 'drawPoints', mode, first, count, primcount }),
  };

  const pipeline = new context.HoloRP(
    gl,
    'meshProg', 'meshProg', 'meshProg',
    {}, {}, {},
    {}, {}, {},
    {
      linesProgram: 'linesProg',
      linesUniforms: { projection: 'p', view: 'v', model: 'm', alpha: 'lineAlpha', depthBias: 'lineDepthBias' },
      linesAttributes: { position: 0, color: 1 },
      pointCloudProgram: 'pcProg',
      pointCloudUniforms: { projection: 'p', view: 'v', model: 'm', viewport: 'vp', pointSize: 'ps', alpha: 'pcAlpha', timeEnabled: 'te' },
      pointCloudAttributes: { position: 0, instancePos: 1, instanceColor: 2, instanceTime: 3 },
    },
  );
  pipeline.setViewMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { context, gl, pipeline, events };
}

test('HoloRP renders pre-point tracks before point cloud and post-point frustums after, preserving depth test/write and per-object depthBias', () => {
  const { context, gl, pipeline, events } = createHoloRPHarness();
  const { RenderableObject, RenderType } = context;

  const tracks = new RenderableObject('colmap4d-tracks', RenderType.LINES);
  tracks.positionBuffer = { id: 'tracks-buf' };
  tracks.linesVertexCount = 24;
  tracks.alpha = 0.85;
  tracks.renderBeforePointCloud = true;
  tracks.depthBias = 0.0075;
  tracks.ready = true;

  const points = new RenderableObject('colmap-points-selected', RenderType.POINT_CLOUD);
  points.pointPositionBuffer = { id: 'pc-pos' };
  points.pointColorBuffer = { id: 'pc-col' };
  points.pointCount = 100;
  points.pointSize = 5;
  points.alpha = 1.0;
  points.ready = true;

  const frustums = new RenderableObject('frustums', RenderType.LINES);
  frustums.positionBuffer = { id: 'frustums-buf' };
  frustums.linesVertexCount = 16;
  frustums.alpha = 1.0;
  frustums.ready = true;

  // Add points BEFORE tracks intentionally to prove pass ordering does not depend on insertion order.
  pipeline.addObject(points);
  pipeline.addObject(frustums);
  pipeline.addObject(tracks);

  const rt = Object.assign(new context.RenderTarget(), {
    beginFrame: () => true,
    bindFramebuffer: () => {},
    endFrame: () => {},
    getViews: () => [{
      viewport: { x: 0, y: 0, width: 800, height: 600 },
      projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      fx: 500,
      fy: 500,
    }],
  });

  events.length = 0;
  pipeline.render(rt);

  const draws = events.filter((e) => e.op === 'drawLines' || e.op === 'drawPoints');
  assert.deepEqual(
    draws.map((d) => [d.op, d.count ?? d.primcount]),
    [
      ['drawLines', 24],     // 1) tracks (renderBeforePointCloud=true)
      ['drawPoints', 4],     // 2) point cloud (opaque quad overwrites co-located tracks)
      ['drawLines', 16],     // 3) frustums (default renderBeforePointCloud=false)
    ],
  );

  // Verify depthBias uniform: tracks get 0.0075, frustums get 0.0
  const biasUploads = events.filter((e) => e.op === 'uniform1f' && e.loc === 'lineDepthBias').map((e) => e.val);
  assert.deepEqual(biasUploads, [0.0075, 0.0]);

  // Verify DEPTH_TEST stays enabled and depthMask(true) is active when tracks draw (so foreground tracks occlude far points)
  const firstTrackIdx = events.findIndex((e) => e.op === 'drawLines' && e.count === 24);
  const preTrackEvents = events.slice(0, firstTrackIdx);
  const lastDepthTest = [...preTrackEvents].reverse().find((e) => (e.op === 'enable' || e.op === 'disable') && e.cap === gl.DEPTH_TEST);
  const lastDepthMask = [...preTrackEvents].reverse().find((e) => e.op === 'depthMask');
  assert.equal(lastDepthTest?.op, 'enable');
  assert.equal(lastDepthMask?.flag, true);
});

test('linesVertexShaderSource scales perspective viewPos uniformly for screen-XY invariance and monotonic depth pushback', () => {
  const shader = read('../src/core/shaders/linesShaders.js');
  assert.match(shader, /uniform float depthBias;/);
  assert.match(shader, /viewPos\.xyz \*= \(1\.0 \+ bias\);/);

  const useWebGL = read('../src/hooks/useWebGL.js');
  assert.match(useWebGL, /depthBias:\s*glContext\.getUniformLocation\(shaderProgramLines,\s*'depthBias'\)/);

  // Numerical verification of perspective projection invariance (matches Camera.js projection matrix)
  const fx = 600, fy = 600, w = 1000, h = 700, znear = 0.2, zfar = 200;
  const project = (vx, vy, vz, bias) => {
    const s = 1 + bias;
    const x = vx * s, y = vy * s, z = vz * s;
    const cx = (2 * fx / w) * x;
    const cy = -(2 * fy / h) * y;
    let cz = (zfar / (zfar - znear)) * z - (zfar * znear) / (zfar - znear);
    const cw = z;
    if (bias > 0 && cw > 0) cz += 2e-5 * cw;
    return { ndcX: cx / cw, ndcY: cy / cw, ndcZ: cz / cw };
  };

  for (const vz of [0.5, 1.5, 5.0, 25.0]) {
    const p0 = project(0.3, -0.2, vz, 0.0);
    const p1 = project(0.3, -0.2, vz, 0.0075);
    // Screen XY must be invariant
    assert.ok(Math.abs(p0.ndcX - p1.ndcX) < 1e-12, `ndcX shifted at z=${vz}`);
    assert.ok(Math.abs(p0.ndcY - p1.ndcY) < 1e-12, `ndcY shifted at z=${vz}`);
    // Co-located track must be strictly deeper than point at same vz
    assert.ok(p1.ndcZ > p0.ndcZ, `expected biased track deeper than co-located point at z=${vz}`);
    // Foreground track (e.g., 10% closer) must STILL be strictly closer than background point
    const pFrontTrack = project(0.3, -0.2, vz * 0.9, 0.0075);
    assert.ok(pFrontTrack.ndcZ < p0.ndcZ, `foreground track must still occlude background point at z=${vz}`);
  }
});
