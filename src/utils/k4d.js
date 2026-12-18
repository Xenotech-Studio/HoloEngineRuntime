/** K4D v1.0 CPU & HTTP-Range progressive reader.
 * Spec: docs/k4d-format.md. All multi-byte fields are little-endian.
 * Decodes into the 32-texel (128-word) RGBA32UI runtime record interface,
 * storing activated temporal gate in word 74 and preserving native model time
 * via k4dTimeStart/k4dTimeSpan (zero rescaling loss on physical seconds).
 */

export const K4D_MAGIC = 0x3144344b; // ASCII "K4D1"
export const K4D_VERSION_MAJOR = 1;
export const K4D_VERSION_MINOR = 0;
export const K4D_HEADER_BYTES = 16;
export const K4D_CHUNK_ALIGN = 16;
export const K4D_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export const K4D_SH_C0 = 0.28209479177387814;

const VALID_CULL_MODES = new Set(['none', 'marginal_t', 'temporal_opacity']);
const VALID_APPEARANCE_MODES = new Set(['rgb_direct', 'sh_gsplat']);
const VALID_COLOR_CLAMPS = new Set(['none', 'nonnegative', 'unit']);
const VALID_TIME_UNITS = new Set(['normalized', 'seconds']);
const VALID_COORD_SPACES = new Set(['training', 'world']);
const VALID_CHUNKING_STRATEGIES = new Set(['single', 'importance_lod', 'temporal_window', 'source_order']);
const VALID_CHUNK_KINDS = new Set([
  'geometry_core',
  'motion_linear',
  'motion_poly23',
  'rot_omega',
  'temporal_gate',
  'color_rgb',
  'color_sh_dc',
  'color_sh_rest',
]);
const CULL_MODE_INT = { none: 0, marginal_t: 1, temporal_opacity: 2 };
const COLOR_CLAMP_INT = { none: 0, nonnegative: 1, unit: 2 };

const fail = (message) => { throw new Error(`K4D: ${message}`); };
const isSafeInt = (x, min = 0) => Number.isSafeInteger(x) && x >= min;
const isFiniteNum = (x) => typeof x === 'number' && Number.isFinite(x);
const align16 = (n) => Math.ceil(n / 16) * 16;
const sigmoid = (x) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));

function parseInt64String(value, name) {
  if (typeof value !== 'string' || !value || value.length > 20 || !/^-?\d+$/.test(value)) {
    fail(`${name} must be a canonical decimal int64 string`);
  }
  const big = BigInt(value);
  if (big.toString() !== value || big < -(1n << 63n) || big >= (1n << 63n)) {
    fail(`${name} out of int64 range or non-canonical`);
  }
  return big;
}

/** Reject duplicate object keys in JSON text before JSON.parse. */
function assertNoDuplicateJsonKeys(text) {
  let i = 0;
  const n = text.length;
  const skipWs = () => { while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i++; };
  const readString = () => {
    if (text[i] !== '"') fail('expected JSON string');
    const start = i++;
    while (i < n) {
      const ch = text[i++];
      if (ch === '\\') { i++; continue; }
      if (ch === '"') return JSON.parse(text.slice(start, i));
    }
    fail('unterminated JSON string');
  };
  const scanValue = () => {
    skipWs();
    if (i >= n) fail('unexpected end of JSON');
    const ch = text[i];
    if (ch === '{') {
      i++;
      skipWs();
      const seen = new Set();
      if (text[i] === '}') { i++; return; }
      while (true) {
        skipWs();
        const key = readString();
        if (seen.has(key)) fail(`duplicate JSON key ${JSON.stringify(key)}`);
        seen.add(key);
        skipWs();
        if (text[i++] !== ':') fail('expected ":" in JSON object');
        scanValue();
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return; }
        fail('expected "," or "}" in JSON object');
      }
    } else if (ch === '[') {
      i++;
      skipWs();
      if (text[i] === ']') { i++; return; }
      while (true) {
        scanValue();
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return; }
        fail('expected "," or "]" in JSON array');
      }
    } else if (ch === '"') {
      readString();
    } else {
      const start = i;
      while (i < n && !',]} \t\r\n'.includes(text[i])) i++;
      if (i === start) fail('invalid JSON token');
    }
  };
  scanValue();
}

function elementBytes(kind, encoding, shDegree) {
  if (encoding !== 'f32') fail(`unsupported chunk encoding ${encoding}`);
  switch (kind) {
    case 'geometry_core': return 13 * 4;
    case 'motion_linear': return 3 * 4;
    case 'motion_poly23': return 6 * 4;
    case 'rot_omega': return 4 * 4;
    case 'temporal_gate': return 1 * 4;
    case 'color_rgb':
    case 'color_sh_dc': return 3 * 4;
    case 'color_sh_rest': {
      const restBases = (shDegree + 1) ** 2 - 1;
      if (restBases <= 0) fail('color_sh_rest forbidden when sh_degree == 0');
      return 3 * restBases * 4;
    }
    default: fail(`unknown chunk kind ${kind}`);
  }
}

export function validateK4DManifest(manifest, dataOffset, fileSize = null) {
  if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object') fail('manifest must be an object');
  if (manifest.format !== 'k4d') fail(`invalid format ${manifest.format}`);
  if (manifest.schema_version !== 1) fail(`unsupported schema_version ${manifest.schema_version}`);
  const reqExt = manifest.required_extensions ?? [];
  if (!Array.isArray(reqExt) || !reqExt.every(x => typeof x === 'string')) fail('invalid required_extensions');
  if (reqExt.length > 0) fail(`unsupported required_extensions: ${reqExt.join(', ')}`);
  const count = manifest.gaussian_count;
  if (!isSafeInt(count, 0)) fail(`invalid gaussian_count ${count}`);

  const model = manifest.model;
  if (!model || typeof model !== 'object') fail('missing model');
  const motion = model.motion;
  if (!motion || ![0, 1, 3].includes(motion.max_degree) || typeof motion.has_omega !== 'boolean') {
    fail('invalid model.motion');
  }
  const temporal = model.temporal;
  if (!temporal || temporal.kernel !== 'gaussian_std' || typeof temporal.has_gate !== 'boolean' ||
      !VALID_CULL_MODES.has(temporal.cull_mode) || !isFiniteNum(temporal.cull_threshold) ||
      temporal.cull_threshold < 0 || temporal.cull_threshold > 1 ||
      (temporal.cull_mode === 'none' && temporal.cull_threshold !== 0) ||
      !isFiniteNum(temporal.opacity_floor) || temporal.opacity_floor < 0 || temporal.opacity_floor > 1 ||
      (temporal.min_sigma_t !== undefined && temporal.min_sigma_t !== null && (!isFiniteNum(temporal.min_sigma_t) || temporal.min_sigma_t <= 0))) {
    fail('invalid model.temporal');
  }
  const app = model.appearance;
  if (!app || !VALID_APPEARANCE_MODES.has(app.mode) || !isSafeInt(app.sh_degree, 0) || app.sh_degree > 3 ||
      (app.mode === 'rgb_direct' && app.sh_degree !== 0) ||
      (app.mode === 'sh_gsplat' && app.sh_layout !== 'channel_major') ||
      !VALID_COLOR_CLAMPS.has(app.color_clamp)) {
    fail('invalid model.appearance');
  }
  const hints = model.render_hints ?? {};
  if (typeof hints !== 'object' || Array.isArray(hints)) fail('invalid render_hints');
  const applyDepthFade = hints.apply_depth_fade ?? false;
  const quadTailSigma = hints.quad_tail_sigma ?? 2.0;
  const eps2d = hints.eps2d ?? 0.3;
  if (typeof applyDepthFade !== 'boolean' || !isFiniteNum(quadTailSigma) || quadTailSigma <= 0 || quadTailSigma > 4 ||
      !isFiniteNum(eps2d) || eps2d <= 0) {
    fail('invalid model.render_hints');
  }

  const tl = manifest.timeline;
  if (!tl || !VALID_TIME_UNITS.has(tl.units) || typeof tl.clock_domain !== 'string' || !tl.clock_domain.trim() ||
      !Array.isArray(tl.playback_window) || tl.playback_window.length !== 2 ||
      !tl.playback_window.every(isFiniteNum) || !(tl.playback_window[1] > tl.playback_window[0]) ||
      !Number.isFinite(tl.playback_window[1] - tl.playback_window[0])) {
    fail('invalid timeline');
  }
  if (tl.model_origin_ns !== undefined && tl.model_origin_ns !== null) {
    parseInt64String(tl.model_origin_ns, 'timeline.model_origin_ns');
  }
  if (tl.reference_timestamps_ns !== undefined && tl.reference_timestamps_ns !== null) {
    if (!Array.isArray(tl.reference_timestamps_ns) || tl.reference_timestamps_ns.length < 1) {
      fail('invalid timeline.reference_timestamps_ns');
    }
    let prev = null;
    for (let k = 0; k < tl.reference_timestamps_ns.length; k++) {
      const val = parseInt64String(tl.reference_timestamps_ns[k], `reference_timestamps_ns[${k}]`);
      if (prev !== null && val <= prev) fail('reference_timestamps_ns must be strictly increasing');
      prev = val;
    }
  }

  const coords = manifest.coordinates;
  if (!coords || !VALID_COORD_SPACES.has(coords.space) || typeof coords.axis_convention !== 'string' || !coords.axis_convention.trim()) {
    fail('invalid coordinates');
  }
  if (coords.world_from_file !== undefined && coords.world_from_file !== null) {
    const m = coords.world_from_file;
    if (!Array.isArray(m) || m.length !== 16 || !m.every(isFiniteNum) || m[12] !== 0 || m[13] !== 0 || m[14] !== 0 || m[15] !== 1) {
      fail('invalid coordinates.world_from_file');
    }
    const det = m[0]*(m[5]*m[10]-m[6]*m[9]) - m[1]*(m[4]*m[10]-m[6]*m[8]) + m[2]*(m[4]*m[9]-m[5]*m[8]);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-18) fail('singular world_from_file');
  }

  const chunking = manifest.chunking;
  if (!chunking || !VALID_CHUNKING_STRATEGIES.has(chunking.strategy) || !isSafeInt(chunking.group_count, 0)) {
    fail('invalid chunking');
  }
  const chunks = manifest.chunks;
  if (!Array.isArray(chunks)) fail('manifest.chunks must be an array');

  if (count === 0) {
    if (chunks.length !== 0) fail('chunks must be empty when gaussian_count == 0');
    if (fileSize !== null && fileSize !== dataOffset) fail('trailing bytes in empty K4D file');
    return { groups: new Map(), expectedEof: dataOffset };
  }
  if (chunking.group_count < 1) fail('chunking.group_count must be >= 1');

  const groups = new Map();
  const spans = [];
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    if (!ch || typeof ch !== 'object') fail(`chunks[${i}] must be object`);
    if (!VALID_CHUNK_KINDS.has(ch.kind)) fail(`chunks[${i}] unknown kind ${ch.kind}`);
    if (ch.encoding !== 'f32') fail(`chunks[${i}] unsupported encoding ${ch.encoding}`);
    if ((ch.compression ?? 'none') !== 'none') fail(`chunks[${i}] unsupported compression ${ch.compression}`);
    if (!isSafeInt(ch.group, 0) || ch.group >= chunking.group_count ||
        !isSafeInt(ch.gaussian_offset, 0) || !isSafeInt(ch.gaussian_count, 1) ||
        ch.gaussian_offset + ch.gaussian_count > count ||
        !isSafeInt(ch.byte_offset, dataOffset) || ch.byte_offset % K4D_CHUNK_ALIGN !== 0 ||
        !isSafeInt(ch.byte_length, 1)) {
      fail(`chunks[${i}] invalid bounds or alignment`);
    }
    const expBytes = ch.gaussian_count * elementBytes(ch.kind, ch.encoding, app.sh_degree);
    if (ch.byte_length !== expBytes || !Number.isSafeInteger(ch.byte_offset + ch.byte_length)) {
      fail(`chunks[${i}] byte_length mismatch (got ${ch.byte_length}, expected ${expBytes})`);
    }
    if (ch.kind === 'motion_linear' && motion.max_degree < 1) fail('motion_linear with max_degree < 1');
    if (ch.kind === 'motion_poly23' && motion.max_degree < 3) fail('motion_poly23 with max_degree < 3');
    if (ch.kind === 'rot_omega' && !motion.has_omega) fail('rot_omega with has_omega == false');
    if (ch.kind === 'temporal_gate' && !temporal.has_gate) fail('temporal_gate with has_gate == false');
    if (ch.kind === 'color_rgb' && app.mode !== 'rgb_direct') fail('color_rgb with sh_gsplat');
    if ((ch.kind === 'color_sh_dc' || ch.kind === 'color_sh_rest') && app.mode !== 'sh_gsplat') fail(`${ch.kind} with rgb_direct`);

    let g = groups.get(ch.group);
    if (!g) {
      g = { group: ch.group, offset: ch.gaussian_offset, count: ch.gaussian_count, chunks: Object.create(null) };
      groups.set(ch.group, g);
    } else if (g.offset !== ch.gaussian_offset || g.count !== ch.gaussian_count) {
      fail(`group ${ch.group} chunks disagree on gaussian range`);
    }
    if (Object.hasOwn(g.chunks, ch.kind)) fail(`duplicate chunk kind ${ch.kind} in group ${ch.group}`);
    g.chunks[ch.kind] = ch;
    spans.push([ch.byte_offset, ch.byte_offset + ch.byte_length, align16(ch.byte_offset + ch.byte_length)]);
  }

  let cursor = 0;
  const reqColor = app.mode === 'rgb_direct' ? 'color_rgb' : 'color_sh_dc';
  for (let gi = 0; gi < chunking.group_count; gi++) {
    const g = groups.get(gi);
    if (!g) fail(`missing group ${gi}`);
    if (g.offset !== cursor) fail(`group ${gi} starts at ${g.offset}, expected ${cursor}`);
    if (!g.chunks.geometry_core || !g.chunks[reqColor]) fail(`group ${gi} missing required core/color chunks`);
    cursor += g.count;
  }
  if (cursor !== count) fail(`group counts sum to ${cursor}, expected ${count}`);

  spans.sort((a, b) => a[0] - b[0]);
  let curByte = dataOffset;
  for (const [start, , alignedEnd] of spans) {
    if (start < curByte) fail(`overlapping chunks at byte ${start}`);
    if (start !== curByte) fail(`unindexed gap between chunks at byte ${curByte}..${start}`);
    curByte = alignedEnd;
  }
  if (fileSize !== null && curByte !== fileSize) {
    fail(`file size mismatch: expected ${curByte}, got ${fileSize}`);
  }
  return { groups, expectedEof: curByte };
}

export function parseK4DHeader(prefixBytes, totalFileSize = null) {
  const bytes = prefixBytes instanceof Uint8Array ? prefixBytes : new Uint8Array(prefixBytes);
  if (bytes.byteLength < K4D_HEADER_BYTES) fail('truncated K4D header (< 16 bytes)');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== K4D_MAGIC) fail('invalid K4D magic');
  if (dv.getUint16(4, true) !== K4D_VERSION_MAJOR) fail(`unsupported major version ${dv.getUint16(4, true)}`);
  if (dv.getUint32(8, true) !== 0) fail('unsupported nonzero header flags');
  const mlen = dv.getUint32(12, true);
  if (mlen === 0 || mlen > K4D_MAX_MANIFEST_BYTES) fail(`invalid manifest length ${mlen}`);
  const dataOffset = align16(K4D_HEADER_BYTES + mlen);
  if (bytes.byteLength < dataOffset) return { needBytes: dataOffset, manifestLength: mlen, dataOffset };
  const rawManifest = bytes.subarray(K4D_HEADER_BYTES, K4D_HEADER_BYTES + mlen);
  if (rawManifest[0] === 0xef && rawManifest[1] === 0xbb && rawManifest[2] === 0xbf) fail('JSON BOM forbidden');
  for (let i = K4D_HEADER_BYTES + mlen; i < dataOffset; i++) {
    if (bytes[i] !== 0) fail('nonzero header alignment padding');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(rawManifest);
  assertNoDuplicateJsonKeys(text);
  const manifest = JSON.parse(text);
  const layout = validateK4DManifest(manifest, dataOffset, totalFileSize);
  return { manifest, dataOffset, layout };
}

function buildRuntimeMeta(manifest, runtime, width, height, activeCount) {
  const model = manifest.model;
  const tl = manifest.timeline;
  const app = model.appearance;
  const temporal = model.temporal;
  const hints = model.render_hints ?? {};
  const tStart = tl.playback_window[0];
  const tSpan = tl.playback_window[1] - tl.playback_window[0];
  return {
    data: new Uint32Array(runtime.buffer),
    buffer: runtime,
    width,
    height,
    gaussianCount: activeCount,
    totalGaussianCount: manifest.gaussian_count,
    gaussStridePixels: 32,
    precisionVariant: 'kiriv_f32',
    representation: 'k4d',
    sourceFormat: 'k4d',
    renderType: '4dgs',
    colorEncoding: app.mode === 'sh_gsplat' ? 'sh' : 'rgb',
    shDegree: app.sh_degree,
    sphericalHarmonicsDegree: app.sh_degree,
    opacityFloor: temporal.opacity_floor,
    k4dHeader: manifest,
    k4dTimeStart: tStart,
    k4dTimeSpan: tSpan,
    k4dCullMode: CULL_MODE_INT[temporal.cull_mode],
    k4dCullThreshold: temporal.cull_threshold,
    k4dColorClamp: COLOR_CLAMP_INT[app.color_clamp],
    k4dDepthFade: Boolean(hints.apply_depth_fade ?? false),
    quadTailSigma: hints.quad_tail_sigma ?? 2.0,
    cameras: manifest.cameras ?? null,
  };
}

/** Decode one chunk group into the 128-word runtime Float32Array at its gaussian_offset. */
export function decodeK4DGroupIntoRuntime(manifest, groupEntry, chunkBuffers, runtime) {
  const app = manifest.model.appearance;
  const temporal = manifest.model.temporal;
  const count = groupEntry.count;
  const rowOffset = groupEntry.offset;
  const shMode = app.mode === 'sh_gsplat';
  const degree = app.sh_degree;
  const bases = (degree + 1) ** 2;
  const restPerChan = bases - 1;
  const minLogSigma = temporal.min_sigma_t !== null && temporal.min_sigma_t !== undefined
    ? Math.fround(Math.log(temporal.min_sigma_t))
    : null;

  const dvOf = (kind) => {
    const buf = chunkBuffers[kind];
    if (!buf) return null;
    return new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  };
  const coreDv = dvOf('geometry_core');
  const colDv = dvOf(shMode ? 'color_sh_dc' : 'color_rgb');
  const m1Dv = dvOf('motion_linear');
  const m23Dv = dvOf('motion_poly23');
  const omDv = dvOf('rot_omega');
  const gateDv = dvOf('temporal_gate');
  const restDv = dvOf('color_sh_rest');
  if (!coreDv || !colDv) fail(`missing core/color buffer for group ${groupEntry.group}`);

  for (let i = 0; i < count; i++) {
    const base = (rowOffset + i) * 128;
    const cb = i * 52;
    const x = coreDv.getFloat32(cb + 0, true);
    const y = coreDv.getFloat32(cb + 4, true);
    const z = coreDv.getFloat32(cb + 8, true);
    const qw = coreDv.getFloat32(cb + 12, true);
    const qx = coreDv.getFloat32(cb + 16, true);
    const qy = coreDv.getFloat32(cb + 20, true);
    const qz = coreDv.getFloat32(cb + 24, true);
    const lsx = coreDv.getFloat32(cb + 28, true);
    const lsy = coreDv.getFloat32(cb + 32, true);
    const lsz = coreDv.getFloat32(cb + 36, true);
    const opLogit = coreDv.getFloat32(cb + 40, true);
    const tc = coreDv.getFloat32(cb + 44, true);
    const logSigma = coreDv.getFloat32(cb + 48, true);

    if (![x, y, z, qw, qx, qy, qz, lsx, lsy, lsz, opLogit, tc, logSigma].every(Number.isFinite)) {
      fail(`nonfinite geometry_core at gaussian ${rowOffset + i}`);
    }
    if (Math.hypot(qw, qx, qy, qz) === 0) fail(`zero quaternion at gaussian ${rowOffset + i}`);
    if (minLogSigma !== null && logSigma < minLogSigma) fail(`log_sigma_t below min_sigma_t at ${rowOffset + i}`);
    const sx = Math.exp(lsx), sy = Math.exp(lsy), sz = Math.exp(lsz);
    const sigma = Math.exp(logSigma);
    const commonWidth = Math.SQRT2 * sigma;
    if (!Number.isFinite(sx) || sx <= 0 || !Number.isFinite(sy) || sy <= 0 || !Number.isFinite(sz) || sz <= 0) {
      fail(`invalid activated scale at gaussian ${rowOffset + i}`);
    }
    if (!Number.isFinite(commonWidth) || commonWidth <= 0) {
      fail(`invalid activated sigma_t at gaussian ${rowOffset + i}`);
    }

    runtime[base + 0] = x; runtime[base + 1] = y; runtime[base + 2] = z;
    runtime[base + 3] = qw; runtime[base + 4] = qx; runtime[base + 5] = qy; runtime[base + 6] = qz;
    runtime[base + 7] = sx; runtime[base + 8] = sy; runtime[base + 9] = sz;
    runtime[base + 10] = sigmoid(opLogit);
    runtime[base + 11] = tc;
    runtime[base + 12] = commonWidth;

    if (m1Dv) {
      const mb = i * 12;
      for (let k = 0; k < 3; k++) {
        const v = m1Dv.getFloat32(mb + k * 4, true);
        if (!Number.isFinite(v)) fail(`nonfinite motion_linear at ${rowOffset + i}`);
        runtime[base + 13 + k] = v;
      }
    }
    if (m23Dv) {
      const mb = i * 24;
      for (let k = 0; k < 6; k++) {
        const v = m23Dv.getFloat32(mb + k * 4, true);
        if (!Number.isFinite(v)) fail(`nonfinite motion_poly23 at ${rowOffset + i}`);
        runtime[base + 16 + k] = v;
      }
    }
    if (omDv) {
      const ob = i * 16;
      for (let k = 0; k < 4; k++) {
        const v = omDv.getFloat32(ob + k * 4, true);
        if (!Number.isFinite(v)) fail(`nonfinite rot_omega at ${rowOffset + i}`);
        runtime[base + 22 + k] = v;
      }
    }
    if (gateDv) {
      const g = gateDv.getFloat32(i * 4, true);
      if (!Number.isFinite(g) || g < 0 || g > 1) fail(`invalid temporal_gate at ${rowOffset + i}`);
      runtime[base + 74] = g;
    } else {
      runtime[base + 74] = 0;
    }

    const colb = i * 12;
    const c0 = colDv.getFloat32(colb + 0, true);
    const c1 = colDv.getFloat32(colb + 4, true);
    const c2 = colDv.getFloat32(colb + 8, true);
    if (!Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(c2)) {
      fail(`nonfinite color DC at ${rowOffset + i}`);
    }
    if (!shMode) {
      runtime[base + 26] = c0; runtime[base + 27] = c1; runtime[base + 28] = c2;
    } else {
      runtime[base + 26 + 0 * bases] = c0;
      runtime[base + 26 + 1 * bases] = c1;
      runtime[base + 26 + 2 * bases] = c2;
      if (restDv && restPerChan > 0) {
        const rb = i * restPerChan * 3 * 4;
        for (let ch = 0; ch < 3; ch++) {
          for (let j = 0; j < restPerChan; j++) {
            const v = restDv.getFloat32(rb + (ch * restPerChan + j) * 4, true);
            if (!Number.isFinite(v)) fail(`nonfinite sh_rest at ${rowOffset + i}`);
            runtime[base + 26 + ch * bases + 1 + j] = v;
          }
        }
      }
    }
  }
}

export function parseK4D(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const parsed = parseK4DHeader(bytes, bytes.byteLength);
  if (parsed.needBytes) fail('truncated K4D manifest');
  const { manifest, layout } = parsed;
  const count = manifest.gaussian_count;
  const width = 4096;
  const height = Math.max(1, Math.ceil((Math.max(count, 1) * 32) / width));
  let runtime;
  try { runtime = new Float32Array(width * height * 4); }
  catch { fail(`cannot allocate ${width * height * 16} bytes for decoded K4D records`); }

  for (let gi = 0; gi < manifest.chunking.group_count; gi++) {
    const g = layout.groups.get(gi);
    const buffers = Object.create(null);
    for (const [kind, ch] of Object.entries(g.chunks)) {
      const end = ch.byte_offset + ch.byte_length;
      const alignedEnd = align16(end);
      for (let p = end; p < alignedEnd; p++) {
        if (bytes[p] !== 0) fail(`nonzero alignment padding after chunk ${ch.id}`);
      }
      buffers[kind] = bytes.subarray(ch.byte_offset, end);
    }
    decodeK4DGroupIntoRuntime(manifest, g, buffers, runtime);
  }
  return buildRuntimeMeta(manifest, runtime, width, height, count);
}

/** Parse total file size from HTTP Content-Range header ("bytes a-b/TOTAL"). */
function parseContentRangeTotal(header) {
  if (!header) return null;
  const m = /\/(\d+)$/.exec(header.trim());
  return m ? Number(m[1]) : null;
}

/** Fetch ONLY the header + manifest via HTTP Range requests (206 Partial Content). */
export async function fetchK4DManifestRange(url, { fetchImpl = globalThis.fetch, signal, initialBytes = 65536 } = {}) {
  const r0 = await fetchImpl(url, { headers: { Range: `bytes=0-${initialBytes - 1}` }, signal });
  if (r0.status !== 206 && r0.status !== 200) fail(`HTTP ${r0.status} fetching K4D header`);
  const buf0 = new Uint8Array(await r0.arrayBuffer());
  const totalSize = r0.status === 206
    ? parseContentRangeTotal(r0.headers.get('content-range'))
    : Number(r0.headers.get('content-length')) || buf0.byteLength;
  const supportsRange = r0.status === 206;
  let head = parseK4DHeader(buf0, totalSize);
  if (head.needBytes) {
    const r1 = await fetchImpl(url, { headers: { Range: `bytes=0-${head.needBytes - 1}` }, signal });
    if (r1.status !== 206 && r1.status !== 200) fail(`HTTP ${r1.status} fetching full K4D manifest`);
    const buf1 = new Uint8Array(await r1.arrayBuffer());
    head = parseK4DHeader(buf1, totalSize);
    if (head.needBytes) fail('truncated K4D manifest response');
  }
  return { ...head, totalSize, supportsRange };
}

/** Real progressive HTTP Range loader: fetches manifest first, then each chunk group by Range. */
export async function loadK4DProgressiveRange(url, { fetchImpl = globalThis.fetch, signal, onGroup, groups = null } = {}) {
  const { manifest, layout, supportsRange, totalSize } = await fetchK4DManifestRange(url, { fetchImpl, signal });
  if (!supportsRange) {
    // Server ignored Range and returned 200; fall back to full single fetch cleanly.
    const fullRes = await fetchImpl(url, { signal });
    if (!fullRes.ok) fail(`HTTP ${fullRes.status} fetching full K4D`);
    const result = parseK4D(new Uint8Array(await fullRes.arrayBuffer()));
    onGroup?.(result, manifest.chunking.group_count - 1, manifest.chunking.group_count, { usedRange: false });
    return { ...result, usedRange: false, rangeRequests: 1 };
  }
  const targetGroups = groups ?? Array.from({ length: manifest.chunking.group_count }, (_, i) => i);
  const totalCount = manifest.gaussian_count;
  const width = 4096;
  const height = Math.max(1, Math.ceil((Math.max(totalCount, 1) * 32) / width));
  const runtime = new Float32Array(width * height * 4);
  let loadedCount = 0;
  let rangeRequests = 1; // manifest prefix request

  for (const gi of targetGroups) {
    const g = layout.groups.get(gi);
    if (!g) fail(`requested group ${gi} does not exist`);
    const entries = Object.values(g.chunks);
    const minOff = Math.min(...entries.map(c => c.byte_offset));
    const maxEnd = Math.max(...entries.map(c => align16(c.byte_offset + c.byte_length)));
    const res = await fetchImpl(url, { headers: { Range: `bytes=${minOff}-${maxEnd - 1}` }, signal });
    if (res.status !== 206) fail(`expected HTTP 206 for group ${gi}, got ${res.status}`);
    rangeRequests++;
    const slice = new Uint8Array(await res.arrayBuffer());
    if (slice.byteLength !== maxEnd - minOff) fail(`truncated Range response for group ${gi}`);
    const buffers = Object.create(null);
    for (const [kind, ch] of Object.entries(g.chunks)) {
      const relStart = ch.byte_offset - minOff;
      const relEnd = relStart + ch.byte_length;
      const relAligned = align16(relEnd);
      for (let p = relEnd; p < relAligned; p++) {
        if (slice[p] !== 0) fail(`nonzero alignment padding after chunk ${ch.id}`);
      }
      buffers[kind] = slice.subarray(relStart, relEnd);
    }
    decodeK4DGroupIntoRuntime(manifest, g, buffers, runtime);
    loadedCount = Math.max(loadedCount, g.offset + g.count);
    const snapshot = buildRuntimeMeta(manifest, runtime, width, height, loadedCount);
    onGroup?.(snapshot, gi, targetGroups.length, { usedRange: true, rangeRequests, totalSize });
  }
  const finalMeta = buildRuntimeMeta(manifest, runtime, width, height, loadedCount);
  return { ...finalMeta, usedRange: true, rangeRequests };
}

/** Exact CPU formula oracle on the GPU runtime buffer (matches splatShaders.js and Python oracle). */
export function evaluateK4DRecord(texture, row, viewerTime, cameraOrigin = [0, 0, 0]) {
  if (texture.sourceFormat !== 'k4d' || !Number.isInteger(row) || row < 0 || row >= texture.gaussianCount || !Number.isFinite(viewerTime)) {
    fail('invalid evaluation input');
  }
  const a = texture.buffer;
  const b = row * 128;
  const evalTime = texture.k4dTimeStart + viewerTime * texture.k4dTimeSpan;
  const dt = evalTime - a[b + 11];
  const dt2 = dt * dt;
  const dt3 = dt2 * dt;
  const position = [0, 1, 2].map(k => a[b + k] + a[b + 13 + k] * dt + a[b + 16 + k] * dt2 + a[b + 19 + k] * dt3);
  const q = [0, 1, 2, 3].map(k => a[b + 3 + k] + a[b + 22 + k] * dt);
  const qn = Math.hypot(...q);
  const rotation = q.map(v => v / qn);
  const dts = dt / a[b + 12];
  const marginalT = Math.exp(-(dts * dts));
  const gate = a[b + 74];
  const temporalOpacity = gate + (1 - gate) * marginalT;
  const opacity = Math.max(a[b + 10] * temporalOpacity, texture.opacityFloor);
  let active = true;
  if (texture.k4dCullMode === 1) active = marginalT > texture.k4dCullThreshold;
  else if (texture.k4dCullMode === 2) active = temporalOpacity >= texture.k4dCullThreshold;

  let rgb;
  if (texture.colorEncoding === 'rgb') {
    rgb = [a[b + 26], a[b + 27], a[b + 28]];
  } else {
    let dx = position[0] - cameraOrigin[0];
    let dy = position[1] - cameraOrigin[1];
    let dz = position[2] - cameraOrigin[2];
    const dl = Math.hypot(dx, dy, dz);
    if (dl > 0) { dx /= dl; dy /= dl; dz /= dl; } else { dx = 0; dy = 0; dz = 1; }
    const z2 = dz * dz;
    const basis = [
      0.28209479177387814,
      -0.48860251190292 * dy, 0.48860251190292 * dz, -0.48860251190292 * dx,
      1.092548430592079 * dx * dy, -1.092548430592079 * dy * dz,
      0.9461746957575601 * z2 - 0.3153915652525201, -1.092548430592079 * dx * dz,
      0.5462742152960395 * (dx * dx - dy * dy),
      -0.5900435899266435 * dy * (3 * dx * dx - dy * dy),
      2.890611442640554 * dx * dy * dz,
      dy * (-2.285228997322329 * z2 + 0.4570457994644658),
      dz * (1.865881662950577 * z2 - 1.119528997770346),
      dx * (-2.285228997322329 * z2 + 0.4570457994644658),
      1.445305721320277 * dz * (dx * dx - dy * dy),
      -0.5900435899266435 * dx * (dx * dx - 3 * dy * dy),
    ];
    const n = (texture.shDegree + 1) ** 2;
    rgb = [0.5, 0.5, 0.5];
    for (let j = 0; j < n; j++) {
      rgb[0] += basis[j] * a[b + 26 + j];
      rgb[1] += basis[j] * a[b + 26 + n + j];
      rgb[2] += basis[j] * a[b + 26 + 2 * n + j];
    }
  }
  if (texture.k4dColorClamp === 1) rgb = rgb.map(v => Math.max(v, 0));
  else if (texture.k4dColorClamp === 2) rgb = rgb.map(v => Math.max(0, Math.min(1, v)));

  return { position, rotation, scales: [a[b + 7], a[b + 8], a[b + 9]], marginalT, temporalOpacity, opacity, active, rgb };
}
