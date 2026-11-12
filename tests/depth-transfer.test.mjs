import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDepthSortData, postDepthSortData, createWorker } from '../src/utils/depthWorker.js';

async function orders(message) {
  const result = [], self = { postMessage: m => { if (m.depthIndex) result.push([...m.depthIndex]); } };
  const channel = globalThis.MessageChannel;
  globalThis.MessageChannel = undefined;
  try { createWorker(self); } finally { globalThis.MessageChannel = channel; }
  self.onmessage({ data: message });
  for (const time of [0,.5,1]) {
    const view = [1,0,.2,0,0,1,.3,0,0,0,1,0,0,0,0,1];
    self.onmessage({ data: { view, time, snapshot: { requestId: time*2+1 } } });
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return result;
}

test('transfer only sort fields, preserve render records and match temporal sort for every layout', async () => {
  for (const stride of [4,8,32]) {
    // Nonzero byteOffset also exercises extraction from a view, not its entire backing store.
    const storage = new Float32Array(16 + 3*stride*4);
    const texture = storage.subarray(16), words = new Uint32Array(texture.buffer, texture.byteOffset, texture.length);
    for (let i=0;i<3;i++) {
      const b=i*stride*4;
      texture[b]=i-1; texture[b+2]=2-i;
      if (stride===32) {
        texture[b+11]=.5; texture[b+13]=i-2; texture[b+16]=.25; texture[b+19]=-.5;
        texture[b+26]=12345; // SH must never be included.
      } else { words[b+8]=0x3c003c00; words[b+9]=0x3800bc00; words[b+15]=0x3800; }
    }
    const message={texture,vertexCount:3,gaussStridePixels:stride,...(stride===32?{precisionVariant:'kiriv_f32',representation:'stg'}:{})};
    const expected = await orders(message), original = texture.slice();
    let received;
    postDepthSortData({postMessage(value,transfer) {
      assert.deepEqual(Object.keys(value),['sortData']);
      assert.equal(transfer.length,3);
      assert.equal(transfer.reduce((n,b)=>n+b.byteLength,0),3*52);
      assert.ok(transfer.every(b=>b!==texture.buffer));
      received=structuredClone(value,{transfer});
      assert.ok(transfer.every(b=>b.byteLength===0));
    }},message);
    assert.deepEqual(texture,original);
    assert.deepEqual(await orders(received),expected);
  }
});

test('sort extraction validates count and runtime stride', () => {
  assert.throws(()=>buildDepthSortData({texture:new Float32Array(16),vertexCount:2}),/vertexCount/);
  assert.throws(()=>buildDepthSortData({texture:new Float32Array(128),precisionVariant:'kiriv_f32'}),/stride/);
});

test('failed extraction or transfer terminates the newly created worker', () => {
  let terminated=0;
  const worker={terminate(){terminated++;},postMessage(){throw new Error('transfer failed');}};
  assert.throws(()=>postDepthSortData(worker,{texture:new Float32Array(16),vertexCount:2}),/vertexCount/);
  assert.throws(()=>postDepthSortData(worker,{texture:new Float32Array(16),vertexCount:1}),/transfer failed/);
  assert.equal(terminated,2);
});
