import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  K4D_MAGIC,
  parseK4D,
  parseK4DHeader,
  fetchK4DManifestRange,
  loadK4DProgressiveRange,
  evaluateK4DRecord,
} from '../src/utils/k4d.js';
import { buildDepthSortData } from '../src/utils/depthWorker.js';

function generateFixturesWithPython(dir) {
  const script = `
import json, pathlib, sys
import numpy as np
sys.path.insert(0, '/cloud/cloud-ssd1/Kiri4DGS/packages/k4d_format')
from k4d_format import K4DModel, write_k4d, evaluate_k4d_cpu, affine_convert_time

out = pathlib.Path(${JSON.stringify(dir)})
rng = np.random.default_rng(1234)
n = 24
quats = rng.normal(size=(n, 4)).astype(np.float32); quats[:, 0] += 2.0
model = K4DModel(
    means=rng.normal(size=(n, 3)).astype(np.float32),
    quats=quats,
    log_scales=rng.uniform(-23.5, 1.5, size=(n, 3)).astype(np.float32),
    opacity_logits=rng.uniform(-3.0, 5.0, size=(n,)).astype(np.float32),
    times=rng.uniform(-0.1, 1.9, size=(n,)).astype(np.float32),
    log_sigma_t=rng.uniform(-4.0, 0.5, size=(n,)).astype(np.float32),
    color_mode="sh_gsplat",
    color_dc=rng.uniform(-1.5, 4.0, size=(n, 3)).astype(np.float32),
    sh_rest=rng.normal(scale=0.25, size=(n, 45)).astype(np.float32),
    sh_degree=3,
    color_clamp="nonnegative",
    motion_linear=rng.normal(scale=0.4, size=(n, 3)).astype(np.float32),
    motion_poly23=rng.normal(scale=0.15, size=(n, 6)).astype(np.float32),
    rot_omega=rng.normal(scale=0.08, size=(n, 4)).astype(np.float32),
    temporal_gate=rng.uniform(0.0, 1.0, size=(n,)).astype(np.float32),
    cull_mode="marginal_t",
    cull_threshold=0.05,
    opacity_floor=0.0,
    timeline={
        "units": "seconds",
        "clock_domain": "hololab_clocksync_server_epoch",
        "model_origin_ns": "1795750274402236317",
        "playback_window": [0.027967641, 1.827434412],
        "time_origin_seconds": 0.027967641,
        "time_span_seconds": 1.799466771,
        "nominal_fps": 30.0,
        "n_frames": 50,
        "reference_timestamps_ns": ["1795750274430203958", "1795750274463527396"],
        "playback_camera": "cam0",
    },
    coordinates={"space": "training", "axis_convention": "colmap_rdf", "world_from_file": None},
)
write_k4d(out / "full_seconds.k4d", model, chunk_gaussians=8, chunk_strategy="source_order")
t0, t1 = model.timeline["playback_window"]
t_eval = t0 + 0.63 * (t1 - t0)
ev = evaluate_k4d_cpu(model, t_eval, camera_origin=(0.5, -1.2, 2.3))
(out / "oracle.json").write_text(json.dumps({
    "viewer_time": 0.63,
    "camera_origin": [0.5, -1.2, 2.3],
    "positions": ev["positions"].tolist(),
    "rotations": ev["rotations"].tolist(),
    "scales": ev["scales"].tolist(),
    "marginal_t": ev["marginal_t"].tolist(),
    "temporal_opacity": ev["temporal_opacity"].tolist(),
    "opacity": ev["opacity"].tolist(),
    "active": ev["active"].tolist(),
    "rgb": ev["rgb"].tolist(),
}))

# STG direct RGB negative color fixture
stg = K4DModel(
    means=rng.normal(size=(6, 3)).astype(np.float32),
    quats=quats[:6],
    log_scales=rng.uniform(-6.0, 0.5, size=(6, 3)).astype(np.float32),
    opacity_logits=np.zeros((6,), np.float32),
    times=np.linspace(0, 1, 6, dtype=np.float32),
    log_sigma_t=np.full((6,), -0.5, dtype=np.float32),
    color_mode="rgb_direct",
    color_dc=np.array([[-0.05, 0.2, 1.3]] * 6, dtype=np.float32),
    color_clamp="none",
    cull_mode="temporal_opacity",
    cull_threshold=0.02,
    apply_depth_fade=True,
)
write_k4d(out / "stg_rgb.k4d", stg, chunk_gaussians=0)
`;
  execFileSync('/cloud/cloud-ssd1/envs/kiri/bin/python', ['-c', script], { stdio: 'inherit' });
}

test('K4D cross-language Python<->JS exact math parity, seconds time, gate, SH3, and extreme scales', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4d-js-test-'));
  try {
    generateFixturesWithPython(dir);
    const bytes = fs.readFileSync(path.join(dir, 'full_seconds.k4d'));
    const oracle = JSON.parse(fs.readFileSync(path.join(dir, 'oracle.json'), 'utf8'));
    const tex = parseK4D(bytes);
    assert.equal(tex.sourceFormat, 'k4d');
    assert.equal(tex.gaussianCount, 24);
    assert.equal(tex.colorEncoding, 'sh');
    assert.equal(tex.shDegree, 3);
    assert.equal(tex.k4dCullMode, 1);
    assert.equal(tex.k4dCullThreshold, 0.05);
    assert.equal(tex.k4dHeader.timeline.model_origin_ns, '1795750274402236317');

    for (let i = 0; i < 24; i++) {
      const ev = evaluateK4DRecord(tex, i, oracle.viewer_time, oracle.camera_origin);
      for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(ev.position[k] - oracle.positions[i][k]) < 1e-5, `pos[${i}][${k}]`);
        assert.ok(Math.abs(ev.scales[k] - oracle.scales[i][k]) <= Math.max(1e-12, Math.abs(oracle.scales[i][k]) * 1e-5));
        assert.ok(Math.abs(ev.rgb[k] - oracle.rgb[i][k]) < 1e-5, `rgb[${i}][${k}]`);
      }
      for (let k = 0; k < 4; k++) {
        assert.ok(Math.abs(ev.rotation[k] - oracle.rotations[i][k]) < 1e-5);
      }
      assert.ok(Math.abs(ev.marginalT - oracle.marginal_t[i]) < 1e-5);
      assert.ok(Math.abs(ev.temporalOpacity - oracle.temporal_opacity[i]) < 1e-5);
      assert.ok(Math.abs(ev.opacity - oracle.opacity[i]) < 1e-5);
      assert.equal(ev.active, oracle.active[i]);
    }

    // Verify depthWorker builds compact sort data cleanly for K4D
    const sortData = buildDepthSortData({
      texture: tex.buffer,
      gaussStridePixels: tex.gaussStridePixels,
      vertexCount: tex.gaussianCount,
      precisionVariant: tex.precisionVariant,
      representation: tex.representation,
      timeStart: tex.k4dTimeStart,
      timeSpan: tex.k4dTimeSpan,
    });
    assert.equal(sortData.vertexCount, 24);
    assert.equal(sortData.hasMotion, true);
    assert.equal(sortData.timeStart, tex.k4dTimeStart);
    assert.equal(sortData.timeSpan, tex.k4dTimeSpan);

    // Verify STG direct RGB unclamped negative value survives
    const stgTex = parseK4D(fs.readFileSync(path.join(dir, 'stg_rgb.k4d')));
    assert.equal(stgTex.colorEncoding, 'rgb');
    assert.equal(stgTex.k4dColorClamp, 0);
    assert.equal(stgTex.k4dDepthFade, true);
    const stgEv = evaluateK4DRecord(stgTex, 0, 0.0);
    assert.ok(stgEv.rgb[0] < -0.04 && stgEv.rgb[2] > 1.2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K4D real HTTP 206 Range manifest probe and progressive group loading', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4d-range-test-'));
  let server;
  try {
    generateFixturesWithPython(dir);
    const filePath = path.join(dir, 'full_seconds.k4d');
    const fullBytes = fs.readFileSync(filePath);
    const rangeLog = [];

    server = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), fullBytes.length - 1) : fullBytes.length - 1;
        rangeLog.push({ start, end });
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${fullBytes.length}`,
          'Content-Length': String(end - start + 1),
        });
        res.end(fullBytes.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'Content-Length': String(fullBytes.length) });
        res.end(fullBytes);
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/model.k4d`;

    const head = await fetchK4DManifestRange(url);
    assert.equal(head.supportsRange, true);
    assert.equal(head.manifest.gaussian_count, 24);
    assert.equal(head.manifest.chunking.group_count, 3);

    const groupSnapshots = [];
    const loaded = await loadK4DProgressiveRange(url, {
      onGroup(snap, gi, total, info) {
        groupSnapshots.push({ gi, total, count: snap.gaussianCount, usedRange: info.usedRange });
      },
    });
    assert.equal(loaded.usedRange, true);
    assert.equal(loaded.rangeRequests, 4); // 1 manifest + 3 groups
    assert.deepEqual(groupSnapshots.map(s => s.count), [8, 16, 24]);

    // Compare Range-loaded buffer bit-for-bit with full-file parseK4D
    const full = parseK4D(fullBytes);
    assert.deepEqual(Array.from(loaded.buffer.subarray(0, 24 * 128)), Array.from(full.buffer.subarray(0, 24 * 128)));
    assert.ok(rangeLog.length >= 4);
  } finally {
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K4D rejects corrupt, truncated, wrong-version, duplicate-key, and unknown-extension inputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4d-bad-test-'));
  try {
    generateFixturesWithPython(dir);
    const valid = fs.readFileSync(path.join(dir, 'full_seconds.k4d'));

    const wrongMagic = Buffer.from(valid);
    wrongMagic.writeUInt32LE(0x12345678, 0);
    assert.throws(() => parseK4D(wrongMagic), /magic/i);

    const wrongVer = Buffer.from(valid);
    wrongVer.writeUInt16LE(9, 4);
    assert.throws(() => parseK4D(wrongVer), /version/i);

    const badFlags = Buffer.from(valid);
    badFlags.writeUInt32LE(2, 8);
    assert.throws(() => parseK4D(badFlags), /flags/i);

    assert.throws(() => parseK4D(valid.subarray(0, valid.length - 8)), /mismatch|truncated/i);
    assert.throws(() => parseK4D(Buffer.concat([valid, Buffer.alloc(16)])), /mismatch/i);

    // Unknown required_extensions
    const mlen = valid.readUInt32LE(12);
    const manifest = JSON.parse(valid.subarray(16, 16 + mlen).toString('utf8'));
    manifest.required_extensions = ['future_ext_v2'];
    const nj = Buffer.from(JSON.stringify(manifest), 'utf8');
    const pad = Math.ceil((16 + nj.length) / 16) * 16 - (16 + nj.length);
    const hdr = Buffer.alloc(16);
    hdr.writeUInt32LE(K4D_MAGIC, 0);
    hdr.writeUInt16LE(1, 4);
    hdr.writeUInt16LE(0, 6);
    hdr.writeUInt32LE(0, 8);
    hdr.writeUInt32LE(nj.length, 12);
    const dataOff = Math.ceil((16 + mlen) / 16) * 16;
    const badExt = Buffer.concat([hdr, nj, Buffer.alloc(pad), valid.subarray(dataOff)]);
    assert.throws(() => parseK4DHeader(badExt, badExt.length), /required_extensions/i);

    // Duplicate JSON key
    const dupJson = Buffer.from('{"format":"k4d","format":"k4d"}', 'utf8');
    const dpad = Math.ceil((16 + dupJson.length) / 16) * 16 - (16 + dupJson.length);
    const dhdr = Buffer.alloc(16);
    dhdr.writeUInt32LE(K4D_MAGIC, 0);
    dhdr.writeUInt16LE(1, 4);
    dhdr.writeUInt32LE(dupJson.length, 12);
    assert.throws(() => parseK4DHeader(Buffer.concat([dhdr, dupJson, Buffer.alloc(dpad)])), /duplicate/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
