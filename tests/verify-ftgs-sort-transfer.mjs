// Opt-in large CPU/real worker measurement; no GPU. node tests/verify-ftgs-sort-transfer.mjs
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { parseFtgsPly } from '../src/utils/ftgsPly.js';
import { createWorker, postDepthSortData } from '../src/utils/depthWorker.js';
const memory=()=>({...process.memoryUsage(),peakRssBytes:process.resourceUsage().maxRSS*1024});
const count=5000064, report={count,baseline:memory()};
const names=['x','y','z','opacity','time','log_duration','velocity_0','velocity_1','velocity_2',
  'scale_0','scale_1','scale_2','rot_0','rot_1','rot_2','rot_3','f_dc_0','f_dc_1','f_dc_2',
  ...Array.from({length:45},(_,i)=>`f_rest_${i}`)];
const header=Buffer.from(['ply','format binary_little_endian 1.0','comment ftgs_version 1','comment time_units normalized',
  'comment sh_degree 3','comment use_velocity 1','comment min_duration 0.02','comment opacity_floor 0.0001',
  `element vertex ${count}`,...names.map(n=>`property float ${n}`),'end_header',''].join('\n'));
const record=Buffer.alloc(names.length*4);
for(const [name,value] of Object.entries({x:1,y:2,z:3,rot_0:1,time:.5,velocity_0:1,velocity_2:.25,log_duration:-1,f_dc_0:.3,f_rest_44:.2})) record.writeFloatLE(value,names.indexOf(name)*4);
let input=Buffer.allocUnsafe(header.length+count*record.length);
header.copy(input);input.fill(record,header.length);
report.inputBytes=input.length;report.beforeDecode=memory();
const texture=parseFtgsPly(input,'generated.ftgs.ply');
report.afterDecode=memory();report.runtimeBytes=texture.buffer.byteLength;
assert.equal(texture.gaussianCount,count);
input=null; // Same lifetime as the fetch input after parsing; GC timing is left natural.
const worker=new Worker(`const {parentPort}=require('node:worker_threads');
  globalThis.MessageChannel=undefined;
  const self={postMessage:m=>parentPort.postMessage({count:m.vertexCount,first:m.depthIndex[0],last:m.depthIndex.at(-1)})};
  (${createWorker.toString()})(self);
  parentPort.on('message',data=>{self.onmessage({data});
    const view=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
    self.onmessage({data:{view,time:.5,snapshot:{requestId:1}}});});`,{eval:true});
try {
  const completed=new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);});
  postDepthSortData(worker,{texture:texture.buffer,vertexCount:count,gaussStridePixels:32,precisionVariant:'kiriv_f32',representation:'freetimegs'});
  report.afterTransfer=memory();report.sort=await completed;report.afterSort=memory();
  report.transferredBytes=count*52;
  assert.deepEqual(report.sort,{count,first:0,last:count-1});
  assert.equal(texture.buffer.byteLength,report.runtimeBytes);
  assert.equal(texture.buffer[(count-1)*128],1);
} finally {await worker.terminate();}
console.log(JSON.stringify(report,null,2));
