import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker, {VideoQueue} from '../src/worker.js';

const root = 'https://worker.test';
const password = 'example-password-for-test';
const secret = 'independent-test-secret';
const status = (env,pass=password) => worker.fetch(new Request(root+'/api/marketing/status', {
  headers:{'X-App-Request':'digital-goods','X-App-Password':pass}
}),env);
function hook(env,id,changes={},token=secret) {
  const message = {message_id:id,chat:{type:'private',id:7},from:{id:7},
    document:{file_id:'file_'+id,file_size:5,file_name:id+'.mov',mime_type:'video/quicktime'},...changes};
  return worker.fetch(new Request(root+'/webhooks/marketing/telegram',{
    method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Bot-Api-Secret-Token':token},
    body:JSON.stringify({update_id:id,message})
  }),env);
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const env = {APP_PASSWORD:password,VIDEO_OWNER_IDS:'7,8',VIDEO_BOT_TOKEN:'999:test',
    VIDEO_WEBHOOK_SECRET:secret,VIDEO_QUEUE:{getByName:()=>({fetch:(...args)=>queue.fetch(new Request(...args))})}};
  const storage = {sql:{exec(sql,...args){
    const statement = db.prepare(sql);
    if (statement.columns().length) return statement.all(...args);
    return {rowsWritten:statement.run(...args).changes};
  }},async sync(){},async setAlarm(){this.pending=true;}};
  const files = new Map();
  env.VIDEO_PREVIEWS = {
    async put(key,body){ files.set(key,await new Response(body).bytes()); },
    async head(key){ return files.has(key) ? {size:files.get(key).length} : null; },
    async get(key,{range}={}) {
      const file = files.get(key);
      if (!file) return null;
      return {size:file.length,body:range ? file.slice(range.offset,range.offset+range.length) : file};
    }
  };
  const queue = new VideoQueue({id:'test',storage},env);
  queue.render = async (file,ad) => {
    if (file==='file_4') throw new Error('Bad insert');
    if (ad) return new Blob([file,ad]).stream();
  };
  return {env,files,queue,async run(){
    assert.equal(storage.pending,true);
    storage.pending=false;
    await queue.alarm();
  },async read(){return (await status(env)).json();}};
}

test('status uses existing auth without Market credentials and defaults to disconnected',async()=>{
  const env = {APP_PASSWORD:password};
  assert.equal((await status(env,'bad')).status,401);
  assert.equal((await status({})).status,503);
  assert.deepEqual(await (await status(env)).json(),{connected:false,insertConfigured:false,jobs:[]});
  assert.equal((await hook(env,1)).status,503);
});

test('webhook rejects wrong secret, ignores non-owners, groups and mismatched private chats',async t=>{
  const {env,read}=fixture(t);
  assert.equal((await hook(env,1,{},password)).status,403);
  const insert={caption:'/insert'};
  await hook(env,2,{...insert,from:{id:9},chat:{id:9,type:'private'}});
  await hook(env,3,{...insert,chat:{id:7,type:'group'}});
  await hook(env,4,{...insert,chat:{id:8,type:'private'}});
  await hook(env,5,{...insert,document:{file_id:'wrong',file_size:21_000_000,file_name:'a.mp4'}});
  assert.deepEqual((await read()).jobs,[]);
});

test('private preview, per-owner validated insert, replay protection and authenticated ranges',async t=>{
  const {env,files,queue,read,run}=fixture(t);
  const ack = await hook(env,1,{caption:'/insert'});
  assert.equal((await ack.json()).method,'sendMessage');
  assert.equal((await read()).insertConfigured,false);
  await run();
  assert.equal((await read()).insertConfigured,true);
  await hook(env,3,{from:{id:8},chat:{type:'private',id:8}});
  await hook(env,4,{caption:'/insert'});
  const replies=await Promise.all([hook(env,5),hook(env,5)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,204]);
  for(let i=0;i<3;i++) await run();
  await hook(env,5);
  await hook(env,7,{message_id:5});
  await queue.alarm();
  assert.equal(files.size,1);
  const {jobs}=await read();
  assert.deepEqual(jobs.map(j=>j.status),['ready','failed','failed']);
  assert.deepEqual(Object.keys(jobs[0]).sort(),['createdAt','name','previewUrl','status']);
  const url = root + jobs[0].previewUrl;
  const get = (range,pass=password) => worker.fetch(new Request(url,{headers:{
    'X-App-Request':'digital-goods','X-App-Password':pass,...(range ? {Range:range} : {})
  }}),env);
  assert.equal((await get(null,'wrong')).status,401);
  const full = await get();
  assert.equal(full.headers.get('cache-control'),'no-store');
  assert.equal(full.headers.get('content-type'),'video/mp4');
  assert.equal(await full.text(),'file_5file_1');
  const part = await get('bytes=5-6');
  assert.equal(part.status,206);
  assert.equal(part.headers.get('content-range'),'bytes 5-6/12');
  assert.equal(await part.text(),'5f');
  assert.equal(await (await get('bytes=-2')).text(),'_1');
  assert.equal((await get('bytes=20-')).status,416);
  env.VIDEO_OWNER_IDS='8';
  assert.equal((await get()).status,404);
});
