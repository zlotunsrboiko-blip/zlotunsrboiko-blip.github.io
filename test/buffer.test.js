import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bufferChannels,bufferSubmit,buildPost} from '../src/buffer.js';
import {handleApi} from '../src/api.js';
const env={APP_PASSWORD:'test-password-only',BUFFER_API_KEY:'fake-key'};
const calls=[];
function mock(url,options){
  calls.push({url,options});
  assert.equal(options.headers.Authorization,'Bearer fake-key');
  assert.equal(options.redirect,'manual');
  if(url.endsWith('/uploads'))return Promise.resolve(Response.json({id:'asset1',status:'ready'}));
  const {query,variables}=JSON.parse(options.body);
  if(query.includes('account'))return Promise.resolve(Response.json({data:{account:{organizations:[{id:'org1'}]}}}));
  if(query.includes('channels'))return Promise.resolve(Response.json({data:{channels:[{id:'ig',name:'Zlotun',service:'instagram'},{id:'tt',name:'Zlotun2',service:'tiktok'},{id:'yt',name:'YT',service:'youtube'}]}}));
  if(query.includes('createPost')){const p=variables.input;assert.equal(p.assets[0].video.id,'asset1');if(p.channelId==='tt')return Promise.resolve(Response.json({data:{createPost:{message:'Example rejected'}}}));return Promise.resolve(Response.json({data:{createPost:{post:{id:'post-'+p.channelId,status:p.saveToDraft?'draft':'buffer'}}}}));}
  throw Error('unexpected');
}
const preview=async()=>new Response(new Uint8Array([0,1,2]),{headers:{'Content-Type':'video/mp4','Content-Length':'3'}});
test('Buffer channels with only allowed network types; no key returned',async()=>{const r=await bufferChannels(env,mock);assert.equal(r.channels.length,3);assert.ok(!JSON.stringify(r).includes('fake-key'));});
test('Buffer draft safely uploads once to same org, reports partial failure',async()=>{calls.length=0;const r=await bufferSubmit({jobId:'1',channelIds:['ig','tt','yt'],text:'test',title:'Title',mode:'draft',confirmed:true,promotional:true},env,mock,preview);assert.equal(calls.filter(x=>x.url.endsWith('/uploads')).length,1);assert.deepEqual(r.results.map(x=>x.ok),[true,false,true]);const posts=calls.filter(x=>x.url.endsWith('buffer.com')&&JSON.parse(x.options.body).query.includes('createPost'));assert.ok(posts.every(x=>JSON.parse(x.options.body).variables.input.saveToDraft===true));});
test('no upload or scheduling without explicit confirmation',async()=>{calls.length=0;await assert.rejects(bufferSubmit({jobId:'1',channelIds:['ig'],text:'test',mode:'queue'},env,mock,preview),/Подтвердите/);assert.equal(calls.length,0);});
test('queue mode uses scheduled next slot, not shareNow',()=>{const p=buildPost({mode:'queue',text:'caption',title:'title',ai:true},{id:'yt',service:'youtube'},'asset1');assert.equal(p.mode,'addToQueue');assert.equal(p.saveToDraft,false);assert.equal(p.metadata.youtube.type,'short');});
test('Buffer routes reject unauthenticated requests',async()=>{const r=await handleApi(new Request('https://x/api/marketing/buffer/channels',{headers:{'x-app-request':'digital-goods','x-app-password':'incorrect'}}),env,mock);assert.equal(r.status,401);});
