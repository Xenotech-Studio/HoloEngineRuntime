import test from 'node:test';
import assert from 'node:assert/strict';
import { openModelDownload, downloadTotal } from '../src/utils/modelDownload.js';

test('only comparable, complete and uncompressed lengths produce a total', () => {
  const response = (status, headers) => ({status,headers:new Headers(headers)});
  assert.equal(downloadTotal(response(200,{'content-length':'101'})),101);
  assert.equal(downloadTotal(response(200,{'content-length':'0'})),0);
  assert.equal(downloadTotal({...response(200,{'content-length':'101'}),type:'cors'}),null);
  for (const headers of [{},{'content-length':'x'},{'content-length':'-1'},
    {'content-length':'101','content-encoding':'gzip'},{'content-length':'9007199254740992'}]) {
    assert.equal(downloadTotal(response(200,headers)),null);
  }
  assert.equal(downloadTotal(response(206,{'content-range':'bytes 0-100/101','content-length':'101'})),101);
  assert.equal(downloadTotal(response(206,{'content-range':'bytes 1-100/101'})),null);
  assert.equal(downloadTotal(response(206,{'content-range':'bytes 0-10/101'})),null);
});

test('one stream counts non-divisible chunks once and only EOF enters processing', async () => {
  const original=globalThis.fetch,clock=Object.getOwnPropertyDescriptor(globalThis,'performance');
  let ticks=0,calls=0;Object.defineProperty(globalThis,'performance',{configurable:true,value:{now:()=>ticks+=101}});
  try {
    globalThis.fetch=async(url,options)=>{
      calls++;assert.equal(options.cache,'no-cache');assert.equal(options.credentials,'same-origin');
      assert.equal(options.mode,'cors');assert.equal(url,'/same.ftgs.ply?token=opaque');
      return new Response(new ReadableStream({start(c){for(const n of [3,7,11])c.enqueue(new Uint8Array(n));c.close();}}),{headers:{'content-length':'21'}});
    };
    const events=[],d=await openModelDownload('/same.ftgs.ply?token=opaque',{onProgress:e=>events.push(e)});
    assert.equal((await d.arrayBuffer()).byteLength,21);await d.close();assert.equal(calls,1);
    assert.deepEqual(events.filter(e=>e.phase==='downloading').map(e=>e.loadedBytes),[0,0,3,10,21]);
    assert.equal(events.at(-1).phase,'processing');assert.equal(events.at(-1).loadedBytes,21);
    assert.ok(events.every(e=>e.totalBytes===21||e.loadedBytes===0));
  } finally {globalThis.fetch=original;Object.defineProperty(globalThis,'performance',clock);}
});

test('unknown, compressed and misleading lengths never fabricate percentages', async () => {
  const original=globalThis.fetch;
  try {
    for(const headers of [{},{'content-length':'5','content-encoding':'gzip'},{'content-length':'1'}]){
      globalThis.fetch=async()=>new Response(new Uint8Array(5),{headers});
      const events=[],d=await openModelDownload('/model',{onProgress:e=>events.push(e)});
      assert.equal((await d.arrayBuffer()).byteLength,5);await d.close();
      assert.equal(events.at(-1).loadedBytes,5);assert.equal(events.at(-1).totalBytes,null);
    }
  }finally{globalThis.fetch=original;}
});

test('stream failure, abort and truncated bodies reject instead of declaring completion', async () => {
  const original=globalThis.fetch;
  try {
    globalThis.fetch=async()=>new Response(new Uint8Array(3),{headers:{'content-length':'5'}});
    let d=await openModelDownload('/truncated');await assert.rejects(()=>d.arrayBuffer(),/Truncated/);await d.close();
    let pull;
    globalThis.fetch=async()=>new Response(new ReadableStream({start(c){pull=c;}}));
    const c=new AbortController(),events=[];d=await openModelDownload('/aborted',{signal:c.signal,onProgress:e=>events.push(e)});
    const pending=d.reader.read();c.abort();pull.enqueue(new Uint8Array(4));
    await assert.rejects(()=>pending,{name:'AbortError'});await d.close();assert.ok(!events.some(e=>e.phase==='processing'));
    globalThis.fetch=async()=>new Response(new ReadableStream({start(c){c.error(new Error('network failed'));}}));
    d=await openModelDownload('/failed');await assert.rejects(()=>d.arrayBuffer(),/network failed/);await d.close();
  }finally{globalThis.fetch=original;}
});
