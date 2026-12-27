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

function fixture(t,extra={}) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const env = {APP_PASSWORD:password,VIDEO_OWNER_IDS:'7,8',VIDEO_BOT_TOKEN:'999:test',
    VIDEO_WEBHOOK_SECRET:secret,...extra,VIDEO_QUEUE:{getByName:()=>({fetch:(...args)=>queue.fetch(new Request(...args))})}};
  const storage = {sql:{exec(sql,...args){
    const statement = db.prepare(sql);
    args=args.map(v=>v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    if (statement.columns().length) return statement.all(...args);
    return {rowsWritten:statement.run(...args).changes};
  }},async sync(){},async setAlarm(){this.pending=true;}};
  const files = new Map();
  env.VIDEO_PREVIEWS = {
    async put(key,body){ files.set(key,await new Response(body).bytes()); },
    async delete(key){files.delete(key);},
    async head(key){ return files.has(key) ? {size:files.get(key).length} : null; },
    async get(key,{range}={}) {
      const file = files.get(key);
      if (!file) return null;
      return {size:file.length,body:range ? file.slice(range.offset,range.offset+range.length) : file};
    }
  };
  const queue = new VideoQueue({id:'test',storage},env);
  const sent=[];
  queue.telegram = async (method,payload) => {sent.push({method,payload});
    if(method==='getMe')return {is_bot:true,username:'ZlotunVideoStudioBot'};
    if(method==='getWebhookInfo')return {url:'https://digital-goods-service.zlotunsr-boiko.workers.dev/webhooks/marketing/telegram'};
    return true;};
  queue.render = async (file,ad) => {
    if (file==='file_4') throw new Error('Bad insert');
    if (ad) return new Blob([file,ad]).stream();
  };
  return {env,files,queue,sent,async run(){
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
  const jobs=(await read()).jobs;
  assert.equal(jobs.length,1);assert.equal(jobs[0].status,'failed');assert.match(jobs[0].error,/20 МБ/);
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
  assert.deepEqual(Object.keys(jobs[0]).sort(),['createdAt','id','name','previewUrl','progress','status']);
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

test('pull renderer uses a separate secret, leases one job, stores private preview',async t=>{
  const {env,queue,read,files}=fixture(t);
  env.VIDEO_RENDERER_MODE='pull';
  env.VIDEO_RENDERER_SECRET='separate-renderer-key-32-chars-or-more';
  queue.download=async id=>new Blob([id]);
  const req=(path,method='POST',lease=null,body=null,token=env.VIDEO_RENDERER_SECRET)=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{
    method,headers:{'Authorization':'Bearer '+token,...(lease?{'X-Render-Lease':lease}:{}),...(body?{'Content-Type':'video/mp4','Content-Length':String(body.length)}:{})},...(body?{body}:{})
  }),env);
  assert.equal((await req('/claim','POST',null,null,'wrong')).status,403);
  assert.equal((await req('/claim')).status,204);
  await hook(env,1,{caption:'/insert'}); await hook(env,2);
  let claim=await (await req('/claim')).json();
  assert.equal(claim.id,1); assert.equal(claim.insert,true);
  assert.equal((await req('/claim')).status,204);
  assert.equal((await req('/1/source','GET','wrong')).status,409);
  assert.equal(await (await req('/1/source','GET',claim.lease)).text(),'file_1');
  assert.equal((await req('/1/ready','POST',claim.lease)).status,204);
  assert.equal((await read()).insertConfigured,true);
  claim=await (await req('/claim')).json(); assert.equal(claim.id,2);
  assert.equal(await (await req('/2/ad','GET',claim.lease)).text(),'file_1');
  assert.equal(await (await req('/2/source','GET',claim.lease)).text(),'file_2');
  assert.equal((await req('/2/ready','POST',claim.lease,'fake-mp4')).status,204);
  assert.equal(files.size,1);
  assert.equal((await req('/2/source','GET',claim.lease)).status,409);
  assert.equal((await req('/claim')).status,204);
  const job=(await read()).jobs[0]; assert.equal(job.status,'ready');
  const get=pass=>worker.fetch(new Request(root+job.previewUrl,{headers:{'X-App-Request':'digital-goods','X-App-Password':pass}}),env);
  assert.equal((await get('bad')).status,401); assert.equal(await (await get(password)).text(),'fake-mp4');
});

test('pull mode: actual Python renderer through HTTP, closed MP4 preview', {skip:!process.env.VIDEO_E2E_INPUT_DIR}, async t=>{
  const {createServer}=await import('node:http');
  const {Readable}=await import('node:stream');
  const {readFile,writeFile}=await import('node:fs/promises');
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {join}=await import('node:path');
  const {env,queue,read}=fixture(t,{VIDEO_RENDERER_MODE:'pull',VIDEO_PREVIEW_STORAGE:'sqlite',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  delete env.VIDEO_PREVIEWS;
  const dir=process.env.VIDEO_E2E_INPUT_DIR;
  queue.download=async id=>new Blob([await readFile(join(dir,id==='file_1'?'demo-alpha.mov':'demo-source.mp4'))]);
  await hook(env,1,{caption:'/insert'}); await hook(env,2);
  const server=createServer(async (req,res)=>{
    try {
      const response=await worker.fetch(new Request(root+req.url,{method:req.method,headers:req.headers,...(req.method==='POST'?{body:Readable.toWeb(req),duplex:'half'}:{})}),env);
      res.writeHead(response.status,Object.fromEntries(response.headers));
      if(response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
    } catch {res.writeHead(500).end();}
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening'); t.after(()=>server.close());
  const port=server.address().port;
  const code=`from pull_renderer import Client, NoRedirect\nimport urllib.request\nc=Client.__new__(Client)\nc.base='http://127.0.0.1:${port}/internal/video-renderer'\nc.secret='separate-renderer-key-32-chars-or-more'\nc.opener=urllib.request.build_opener(NoRedirect())\nassert c.step()\nassert c.step()\nassert not c.step()`;
  const proc=spawn('python',['-c',code],{cwd:'video',stdio:'ignore'});
  const [exit]=await once(proc,'exit'); assert.equal(exit,0);
  const job=(await read()).jobs[0]; assert.equal(job.status,'ready');
  const resp=await worker.fetch(new Request(root+job.previewUrl,{headers:{'X-App-Request':'digital-goods','X-App-Password':password}}),env);
  assert.equal(resp.status,200); const data=new Uint8Array(await resp.arrayBuffer()); assert.ok(data.length>1000);
  assert.equal(Buffer.from(data.slice(4,8)).toString(),'ftyp');
  if(process.env.VIDEO_E2E_OUTPUT) await writeFile(process.env.VIDEO_E2E_OUTPUT,data);
});

test('free SQLite preview storage is private, chunked, and supports range reads', async t=>{
  const {SQLitePreviewBucket}=await import('../src/video-queue.js');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const bucket=new SQLitePreviewBucket((sql,...args)=>{
    const stmt=db.prepare(sql);args=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v);return stmt.columns().length?stmt.all(...args):stmt.run(...args);
  });
  const data=new Uint8Array(660000);for(let i=0;i<data.length;i++) data[i]=i%251;
  await bucket.put('example',new Blob([data])); assert.equal((await bucket.head('example')).size,data.length);
  const output=await new Response((await bucket.get('example')).body).bytes(); assert.deepEqual(output,data);
  const range={offset:262140,length:20}; assert.deepEqual(await new Response((await bucket.get('example',{range})).body).bytes(),data.slice(range.offset,range.offset+range.length));
  assert.equal(await bucket.get('missing'),null);
  await bucket.delete('example'); assert.equal(await bucket.head('example'),null);
});

test('pairing is admin-authenticated, expiring, single-use, private, and does not drop pending messages',async t=>{
  const {env,read,sent,queue}=fixture(t,{VIDEO_OWNER_IDS:''});
  const pair=(pass=password)=>worker.fetch(new Request(root+'/api/marketing/pair',{method:'POST',
    headers:{'X-App-Request':'digital-goods','X-App-Password':pass,'Content-Type':'application/json'},body:'{}'}),env);
  assert.equal((await pair('bad')).status,401);
  assert.equal(sent.length,0);
  assert.equal((await read()).canPair,true);
  assert.equal((await hook(env,1)).status,204);
  const expired=await (await pair()).json();
  queue.sql('UPDATE pairing SET expires=0 WHERE id=1');
  assert.equal((await hook(env,99,{text:'/pair '+expired.code})).status,204);
  const old=await (await pair()).json();
  const next=await (await pair()).json();
  assert.match(next.code,/^[a-f0-9]{32}$/);
  assert.notEqual(old.code,next.code);
  assert.deepEqual(sent.find(v=>v.method==='setWebhook').payload,{url:'https://digital-goods-service.zlotunsr-boiko.workers.dev/webhooks/marketing/telegram',
    secret_token:secret,allowed_updates:['message'],max_connections:1,drop_pending_updates:false});
  assert.equal(JSON.stringify(next).includes(env.VIDEO_BOT_TOKEN),false);
  assert.equal((await hook(env,2,{text:'/pair '+old.code})).status,204);
  assert.equal((await hook(env,3,{text:'/pair '+next.code,from:{id:9},chat:{id:9,type:'group'}})).status,204);
  assert.equal((await hook(env,4,{text:'/pair '+next.code},'wrong')).status,403);
  const response=await hook(env,5,{text:'/pair '+next.code});
  assert.equal(response.status,200);assert.match((await response.json()).text,/Бот подключён/);
  assert.equal((await read()).canPair,false);assert.equal((await read()).connected,true);
  assert.equal((await pair()).status,409);
  assert.equal((await hook(env,6,{text:'/pair '+next.code,from:{id:9},chat:{id:9,type:'private'}})).status,204);
  assert.equal((await hook(env,7,{from:{id:9},chat:{id:9,type:'private'}})).status,204);
  assert.equal((await hook(env,8)).status,200);
  assert.equal((await read()).jobs.length,1);
});

test('batch percentages, partial success, failure reasons, cancellation and replay safety',async t=>{
  const {env,queue,read,sent}=fixture(t,{VIDEO_RENDERER_MODE:'pull',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  queue.download=async id=>new Blob([id]);
  const r=(path,lease=null,data=null,type='application/json')=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{
    method:'POST',headers:{Authorization:'Bearer '+env.VIDEO_RENDERER_SECRET,...(lease?{'X-Render-Lease':lease}:{}),...(data?{'Content-Type':type,'Content-Length':String(data.length)}:{})},...(data?{body:data}:{})
  }),env);
  await hook(env,1,{caption:'/insert'});
  let claim=await (await r('/claim')).json();
  assert.equal((await r('/1/ready',claim.lease)).status,204);
  const batch={media_group_id:'12345'};
  const first=await (await hook(env,2,batch)).json();
  const second=await (await hook(env,3,batch)).json();
  assert.match(first.text,/получено 1/);assert.match(second.text,/получено 2/);
  await hook(env,4,batch);await hook(env,5,batch);
  claim=await (await r('/claim')).json();
  assert.equal(claim.id,2);
  assert.equal((await r('/2/progress',claim.lease,'{"percent":50}')).status,204);
  assert.match(sent.at(-1).payload.text,/50%/);
  assert.equal((await read()).jobs.find(j=>j.name==='2.mov').progress,50);
  assert.equal((await r('/2/ready',claim.lease,'fake-output','video/mp4')).status,204);
  claim=await (await r('/claim')).json();assert.equal(claim.id,3);
  assert.equal((await r('/3/failed',claim.lease,'{"code":"invalid_source"}')).status,204);
  assert.match(sent.at(-1).payload.text,/Видео повреждено/);
  claim=await (await r('/claim')).json();assert.equal(claim.id,4);
  const foreign=await hook(env,6,{text:'/cancel all',from:{id:9},chat:{id:9,type:'private'}});
  assert.equal(foreign.status,204);
  const cancellation=await (await hook(env,7,{text:'/cancel'})).json();
  assert.match(cancellation.text,/Отменено: 2/);
  assert.equal((await r('/4/ready',claim.lease,'no','video/mp4')).status,409);
  const byName=Object.fromEntries((await read()).jobs.map(j=>[j.name,j]));
  assert.equal(byName['2.mov'].status,'ready');
  assert.equal(byName['3.mov'].status,'failed');assert.match(byName['3.mov'].error,/Видео повреждено/);
  assert.equal(byName['4.mov'].status,'cancelled');assert.equal(byName['5.mov'].status,'cancelled');
  await hook(env,8);
  assert.equal((await hook(env,7,{text:'/cancel'})).status,204);
  assert.equal((await read()).jobs.find(j=>j.name==='8.mov').status,'queued');
  assert.equal((await r('/claim')).status,200);
});

test('pairing exposes only safe stage diagnostics, rejects wrong bot and invalidates failed code',async t=>{
  const {env,queue}=fixture(t,{VIDEO_OWNER_IDS:''});
  const pair=()=>worker.fetch(new Request(root+'/api/marketing/pair',{method:'POST',
    headers:{'X-App-Request':'digital-goods','X-App-Password':password,'Content-Type':'application/json'},body:'{}'}),env);
  const old=globalThis.fetch;
  try {
    let called=[];
    globalThis.fetch=async (url,options)=>{
      called.push(url);
      return Response.json({ok:false,error_code:401,description:'secret '+env.VIDEO_BOT_TOKEN+' no access'},{status:401});
    };
    queue.telegram=VideoQueue.prototype.telegram;
    const invalid=await pair();assert.equal(invalid.status,502);
    const result=await invalid.json();assert.match(result.error,/getMe.*401/);
    assert.equal(JSON.stringify(result).includes(env.VIDEO_BOT_TOKEN),false);
    assert.equal(called.length,1);assert.equal([...queue.sql('SELECT * FROM pairing')].length,0);
    globalThis.fetch=async ()=>Response.json({ok:true,result:{is_bot:true,username:'OtherBot'}});
    assert.match((await (await pair()).json()).error,/не к ZlotunVideoStudioBot/);
    globalThis.fetch=async (url)=>url.endsWith('getMe')
      ? Response.json({ok:true,result:{is_bot:true,username:'ZlotunVideoStudioBot'}})
      : Response.json({ok:false,error_code:400,description:'bad webhook: failed to resolve host '+env.VIDEO_BOT_TOKEN},{status:400});
    const webhook=await (await pair()).json();assert.match(webhook.error,/setWebhook.*DNS/);
    assert.equal(JSON.stringify(webhook).includes(env.VIDEO_BOT_TOKEN),false);
  } finally {globalThis.fetch=old;}
});

test('insert menu arms one next file without caption, retries invalid files, rejects albums, and supports cancellation',async t=>{
  const {env,queue,read,run}=fixture(t);
  const reply=await (await hook(env,1,{text:'Заменить рекламу'})).json();
  assert.match(reply.text,/подпись не нужна/);assert.equal(reply.reply_markup.keyboard[0][0].text,'Заменить рекламу');
  await hook(env,2,{media_group_id:'12345'});
  assert.equal((await read()).jobs.length,0);
  await hook(env,3,{document:{file_id:'too_big',file_size:21_000_000,file_name:'big.mov'}});
  assert.equal((await read()).jobs[0].status,'failed');
  assert.equal(queue.insertMode('7'),true);
  const ad=await (await hook(env,5)).json();assert.match(ad.text,/Вставка принята/);
  assert.equal(queue.insertMode('7'),false);
  await run();
  assert.equal((await read()).insertConfigured,true);
  const normal=await (await hook(env,6)).json();assert.match(normal.text,/видео принято/);
  await run();
  assert.equal((await read()).jobs.find(j=>j.name==='6.mov').status,'ready');
  await hook(env,7,{text:'/insert'});
  assert.match((await (await hook(env,8,{text:'Отмена'})).json()).text,/Режим замены рекламы отменён/);
  assert.equal(queue.insertMode('7'),false);
  const replay=await hook(env,7,{text:'/insert'});assert.equal(replay.status,204);
  assert.equal(queue.insertMode('7'),false);
  await hook(env,9,{text:'/insert'});queue.sql('UPDATE insert_mode SET expires=0 WHERE owner=?','7');
  assert.equal(queue.insertMode('7'),false);
  await hook(env,10,{caption:'/insert'});
  assert.equal([...queue.sql('SELECT isInsert FROM clips WHERE id=?',10)][0].isInsert,1);
});

test('poll bridge bootstrap is pinned encrypted, one-shot, independently authenticated; no Worker outbound Telegram',async t=>{
  const {pollCredential}=await import('../src/marketing.js');
  const {encryptBotToken}=await import('../src/video-queue.js');
  const keys=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);
  const pub=Buffer.from(await crypto.subtle.exportKey('spki',keys.publicKey)).toString('base64');
  const enc=await encryptBotToken('dummy-secret-never-live',pub);
  const dec=await crypto.subtle.decrypt({name:'RSA-OAEP'},keys.privateKey,Buffer.from(enc,'base64'));
  assert.equal(new TextDecoder().decode(dec),'dummy-secret-never-live');
  const {env,queue,read,sent}=fixture(t,{VIDEO_OWNER_IDS:'',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',
    VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  queue.telegram=async()=>{throw new Error('Worker must never use Telegram API in poll mode');};
  const auth=await pollCredential(env.VIDEO_BOT_TOKEN);
  const poll=(path,{secret=auth,method='POST',data}={})=>worker.fetch(new Request(root+'/internal/telegram-poll'+path,{
    method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},...(data?{body:JSON.stringify(data)}:{})
  }),env);
  const pair=()=>worker.fetch(new Request(root+'/api/marketing/pair',{method:'POST',
    headers:{'X-App-Request':'digital-goods','X-App-Password':password,'Content-Type':'application/json'},body:'{}'}),env);
  const forward=(id,changes={})=>poll('/updates',{data:{update_id:id,message:{message_id:id,chat:{type:'private',id:7},from:{id:7},
    document:{file_id:'file_'+id,file_size:5,file_name:id+'.mov',mime_type:'video/quicktime'},...changes}}});
  const render=(path,method='POST',lease=null,body=null,type='application/json')=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{
    method,headers:{Authorization:'Bearer '+env.VIDEO_RENDERER_SECRET,...(lease?{'X-Render-Lease':lease}:{}),
    ...(body?{'Content-Type':type,'Content-Length':String(body.length)}:{})},...(body?{body}:{})
  }),env);
  assert.notEqual(auth,env.VIDEO_RENDERER_SECRET);
  assert.equal((await poll('/bootstrap')).status,403);
  const bootstrap=await (await poll('/bootstrap',{secret:env.VIDEO_RENDERER_SECRET,data:{key:pub}})).json();
  assert.equal(Buffer.from(bootstrap.ciphertext,'base64').length,256);
  assert.equal(JSON.stringify(bootstrap).includes(env.VIDEO_BOT_TOKEN),false);
  assert.equal((await poll('/ready',{secret:env.VIDEO_RENDERER_SECRET})).status,403);
  assert.equal((await pair()).status,503);
  assert.equal((await poll('/ready')).status,204);
  assert.equal((await poll('/bootstrap',{secret:env.VIDEO_RENDERER_SECRET})).status,410);
  assert.equal((await hook(env,1)).status,404);
  assert.equal((await forward(2)).status,204);
  assert.equal((await poll('/updates',{secret:env.VIDEO_RENDERER_SECRET,data:{}})).status,403);
  const code=(await (await pair()).json()).code;
  assert.equal((await forward(3,{text:'/pair '+code,chat:{id:8,type:'group'},from:{id:8}})).status,204);
  assert.match((await (await forward(4,{text:'/pair '+code})).json()).text,/Бот подключён/);
  assert.equal((await read()).connected,true);
  assert.equal((await forward(5,{caption:'/insert'})).status,200);
  let claim=await (await render('/claim')).json();
  assert.equal(claim.insert,true);
  assert.equal((await render('/5/source','GET',claim.lease)).status,404);
  assert.equal((await render('/5/source-id','GET','wrong')).status,409);
  assert.equal((await (await render('/5/source-id','GET',claim.lease)).json()).fileId,'file_5');
  assert.equal((await render('/5/ready','POST',claim.lease)).status,204);
  assert.equal((await forward(6)).status,200);
  claim=await (await render('/claim')).json();
  assert.equal((await (await render('/6/ad-id','GET',claim.lease)).json()).fileId,'file_5');
  await render('/6/progress','POST',claim.lease,'{"percent":50}');
  assert.equal((await render('/6/ready','POST',claim.lease,'preview','video/mp4')).status,204);
  const outbox=await (await poll('/notifications',{method:'GET'})).json();
  assert.ok(outbox.length>=4);
  assert.ok(outbox.some(v=>v.text.includes('50%')));
  assert.ok(outbox.some(v=>v.text.includes('разделе «Реклама»')));
  assert.ok(outbox.every(v=>v.owner==='7'));
  assert.equal((await poll('/notifications',{method:'GET',secret:env.VIDEO_RENDERER_SECRET})).status,403);
  assert.equal((await poll('/notifications/'+outbox[0].id+'/ack')).status,204);
  const remaining=await (await poll('/notifications',{method:'GET'})).json();
  assert.equal(remaining.length,outbox.length-1);
  assert.equal(sent.length,0);
});

test('new RSA recovery proof enforces possession, expiry, generation closure, and safe hybrid fallback',async t=>{
  const {pollCredential,webhookCredential}=await import('../src/marketing.js');
  const {verifyBootstrapProof}=await import('../src/video-queue.js');
  const keys=await crypto.subtle.generateKey({name:'RSA-PSS',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const pub=Buffer.from(await crypto.subtle.exportKey('spki',keys.publicKey)).toString('base64');
  const timestamp=Date.now(),nonce='12345678123456781234567812345678';
  const message=new TextEncoder().encode('ZlotunVideoStudio/renderer-recovery/v2\n'+timestamp+'\n'+nonce);
  const proof={timestamp,nonce,signature:Buffer.from(await crypto.subtle.sign({name:'RSA-PSS',saltLength:32},keys.privateKey,message)).toString('base64')};
  assert.equal(await verifyBootstrapProof(proof,pub,timestamp),true);
  assert.equal(await verifyBootstrapProof(proof,pub,timestamp+61000),false);
  assert.equal(await verifyBootstrapProof({...proof,nonce:'abcd'.repeat(8)},pub,timestamp),false);
  const {env,queue,read}=fixture(t,{VIDEO_OWNER_IDS:'',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',
    VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  queue.telegram=async()=>{throw new Error('Forbidden Worker outbound');};
  const auth=await pollCredential(env.VIDEO_BOT_TOKEN),wh=await webhookCredential(env.VIDEO_BOT_TOKEN);
  assert.notEqual(auth,wh);
  const poll=(path,{secret=auth,method='POST',data}={})=>worker.fetch(new Request(root+'/internal/telegram-poll'+path,{
    method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},...(data?{body:JSON.stringify(data)}:{})
  }),env);
  const pair=()=>worker.fetch(new Request(root+'/api/marketing/pair',{method:'POST',
    headers:{'X-App-Request':'digital-goods','X-App-Password':password,'Content-Type':'application/json'},body:'{}'}),env);
  assert.equal((await poll('/recover',{secret:'',data:proof})).status,403);
  assert.equal((await poll('/prepare-webhook',{secret:env.VIDEO_RENDERER_SECRET})).status,403);
  assert.equal((await hook(env,1,{},wh)).status,404);
  assert.equal((await poll('/prepare-webhook')).status,204);
  assert.equal((await hook(env,2,{},wh)).status,204);
  assert.equal((await hook(env,3,{},auth)).status,403);
  assert.equal((await poll('/confirm-webhook')).status,204);
  assert.equal((await poll('/recover',{secret:'',data:proof})).status,410);
  queue.sql('UPDATE poller_state SET lastSeen=0 WHERE id=1');
  assert.equal((await read()).pollerReady,false);
  assert.equal((await read()).transport,'webhook');
  const code=(await (await pair()).json()).code;
  assert.match(code,/^[a-f0-9]{32}$/);
  assert.equal((await hook(env,4,{text:'/pair '+code},wh)).status,200);
  const accepted=await (await hook(env,5,{},wh)).json();
  assert.match(accepted.text,/видео принято/);
  assert.equal((await read()).jobs.length,1);
  assert.equal((await poll('/updates',{data:{}})).status,409);
  assert.equal((await poll('/restore-poll')).status,204);
  assert.equal((await hook(env,6,{},wh)).status,404);
  assert.equal((await read()).transport,'poll');
});

test('Telegram size boundary follows official getFile 20 MiB and no video duration rejection in webhook',async t=>{
  const {env,read}=fixture(t);
  const a=await hook(env,1,{caption:'/insert',document:{file_id:'big_ok',file_size:20*1024*1024,file_name:'long.mov',mime_type:'video/quicktime',duration:90}});
  assert.equal(a.status,200);assert.match((await a.json()).text,/Вставка принята/);
  const b=await hook(env,2,{video:{file_id:'big_no',file_size:20*1024*1024+1,duration:1}});
  assert.match((await b.json()).text,/Telegram Bot API/);
  const c=await hook(env,3,{video:{file_id:'video_no_mime',file_size:1000,duration:300},document:null});
  assert.match((await c.json()).text,/видео принято/);
  const jobs=(await read()).jobs;assert.equal(jobs.find(j=>j.name==='Вставка · long.mov').status,'queued');
  assert.equal(jobs.find(j=>j.name==='Видео 2').status,'failed');
});

test('renderer diagnostics is read-only and private; retry of owned active lease preserves queue and rejects stale output',async t=>{
  const {env,queue,read}=fixture(t,{VIDEO_RENDERER_MODE:'pull',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  queue.download=async id=>new Blob([id]);
  const req=(path,method='POST',lease=null,body=null,token=env.VIDEO_RENDERER_SECRET)=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{
    method,headers:{Authorization:'Bearer '+token,...(lease?{'X-Render-Lease':lease}:{}),
    ...(body?{'Content-Type':'application/json','Content-Length':String(body.length)}:{})},...(body?{body}:{})
  }),env);
  assert.equal((await req('/diagnostics','GET',null,null,'wrong')).status,403);
  await hook(env,1,{caption:'/insert'});
  let claim=await (await req('/claim')).json();
  const first=(await (await req('/diagnostics','GET')).json()).active[0];
  assert.equal(first.progress,10);assert.equal(first.stage,'claimed');assert.equal(first.attempts,1);
  assert.equal((await req('/1/retry','POST',claim.lease,'{}')).status,204);
  assert.equal((await req('/1/ready','POST',claim.lease)).status,409);
  claim=await (await req('/claim')).json();
  assert.equal((await (await req('/diagnostics','GET')).json()).active[0].attempts,2);
  assert.equal((await req('/1/ready','POST',claim.lease)).status,204);
  assert.equal((await read()).insertConfigured,true);
  assert.equal((await (await req('/diagnostics','GET')).json()).active.length,0);
});

test('one Telegram status message per job or batch; acknowledged message IDs survive notifier restarts',async t=>{
  const {pollCredential}=await import('../src/marketing.js');
  const {env,queue}=fixture(t,{VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  const auth=await pollCredential(env.VIDEO_BOT_TOKEN);
  const poll=(path,method='POST',data)=>worker.fetch(new Request(root+'/internal/telegram-poll'+path,{
    method,headers:{Authorization:'Bearer '+auth,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})
  }),env);
  await queue.notify('7','25%','job:8');
  await queue.notify('7','50%','job:8');
  await queue.notify('7','Ошибка отдельного файла');
  const rows=await (await poll('/notifications','GET')).json();
  assert.equal(rows[0].statusKey,'job:8');assert.equal(rows[0].messageId,null);
  assert.equal((await poll('/notifications/'+rows[0].id+'/ack','POST',{messageId:0})).status,422);
  assert.equal((await poll('/notifications/'+rows[0].id+'/ack','POST',{messageId:789})).status,204);
  const remaining=await (await poll('/notifications','GET')).json();
  assert.equal(remaining[0].statusKey,'job:8');assert.equal(remaining[0].messageId,789);
  assert.equal(remaining[1].statusKey,null);assert.equal(remaining[1].messageId,null);
  await poll('/notifications/'+remaining[0].id+'/ack','POST',{messageId:789});
  await queue.notify('7','100% готово','job:8');
  const final=await (await poll('/notifications','GET')).json();
  assert.equal(final.at(-1).messageId,789);
  assert.equal(final.at(-1).statusKey,'job:8');
});

test('direct upload is owner-only, reserves >20MiB, verifies chunks, and streams only under valid renderer lease',async t=>{
  const {env,queue,read}=fixture(t,{VIDEO_OWNER_IDS:'7',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',VIDEO_PREVIEW_STORAGE:'sqlite',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  const upload=(path,body,pass=password,raw=false)=>worker.fetch(new Request(root+'/api/marketing/upload'+path,{method:body===undefined?'GET':'POST',headers:{'X-App-Request':'digital-goods','X-App-Password':pass,'Content-Type':raw?'application/octet-stream':'application/json'},...(body===undefined?{}:{body:raw?body:JSON.stringify(body)})}),env);
  const render=(path,method='POST',lease=null,body=null,token=env.VIDEO_RENDERER_SECRET)=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{method,headers:{Authorization:'Bearer '+token,...(lease?{'X-Render-Lease':lease}:{}),...(body?{'Content-Type':'video/mp4','Content-Length':String(body.length)}:{})},...(body?{body}:{})}),env);
  assert.equal((await upload('/quota',undefined,'bad')).status,401);
  assert.equal((await read()).directUpload,true);
  const total=(await(await upload('/quota')).json()).available;
  const large=await(await upload('/start',{size:21*1024*1024,name:'large.mp4',kind:'source'})).json();assert.ok(large.uploadId);
  assert.equal((await(await upload('/quota')).json()).available,total-21*1024*1024);
  assert.equal((await upload('/'+large.uploadId+'/abort',{})).status,200);
  assert.equal((await(await upload('/quota')).json()).available,total);
  const insert=await(await upload('/start',{size:5,name:'demo.mp4',kind:'insert'})).json(),p='/'+insert.uploadId;
  assert.equal((await upload(p+'/finish',{})).status,409);
  assert.equal((await upload(p+'/chunk/0',new Uint8Array(4),password,true)).status,422);
  const data=new Uint8Array([1,2,3,4,5]);
  assert.equal((await upload(p+'/chunk/0',data,password,true)).status,200);
  assert.equal((await upload(p+'/chunk/0',data,password,true)).status,200);
  assert.equal((await upload(p+'/chunk/0',new Uint8Array(5),password,true)).status,409);
  const accepted=await(await upload(p+'/finish',{})).json();assert.ok(accepted.jobId);
  assert.equal((await(await upload(p+'/finish',{})).json()).jobId,accepted.jobId);
  const claim=await(await render('/claim')).json();assert.equal(claim.id,accepted.jobId);assert.equal(claim.insert,true);
  assert.equal((await render('/'+claim.id+'/source-data','GET','wrong')).status,409);
  assert.equal((await render('/'+claim.id+'/source-data','GET',claim.lease,null,'wrong')).status,403);
  assert.deepEqual(await(await render('/'+claim.id+'/source-id','GET',claim.lease)).json(),{kind:'direct',size:5});
  assert.deepEqual(new Uint8Array(await(await render('/'+claim.id+'/source-data','GET',claim.lease)).arrayBuffer()),data);
  assert.equal((await render('/'+claim.id+'/ready','POST',claim.lease)).status,204);
  assert.equal((await read()).insertConfigured,true);
  assert.equal((await(await upload('/quota')).json()).available,total-5);
  const source=await(await upload('/start',{size:5,name:'clip.mp4',kind:'source'})).json();
  assert.equal((await upload('/'+source.uploadId+'/chunk/0',data,password,true)).status,200);
  await upload('/'+source.uploadId+'/finish',{});
  const second=await(await render('/claim')).json();assert.equal(second.insert,false);
  assert.deepEqual(await(await render('/'+second.id+'/ad-id','GET',second.lease)).json(),{kind:'direct',size:5});
  assert.deepEqual(new Uint8Array(await(await render('/'+second.id+'/ad-data','GET',second.lease)).arrayBuffer()),data);
  assert.equal((await render('/'+second.id+'/failed','POST',second.lease,JSON.stringify({code:'download'}))).status,204);
  assert.equal((await(await upload('/quota')).json()).available,total-5);
});

test('cabinet deletion releases exact direct source, keeps active advert and rejects unauthorized requests',async t=>{
  const {env,queue,read}=fixture(t,{VIDEO_OWNER_IDS:'7',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',VIDEO_PREVIEW_STORAGE:'sqlite',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  const call=(path,body={},pass=password)=>worker.fetch(new Request(root+'/api/marketing/'+path,{method:'POST',headers:{'X-App-Request':'digital-goods','X-App-Password':pass,'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
  const make=async(name,kind)=>{const a=await(await call('upload/start',{size:5,name,kind})).json();await queue.fetch(new Request('https://video/upload/'+a.uploadId+'/chunk/0',{method:'POST',body:new Uint8Array(5)}));return (await(await call('upload/'+a.uploadId+'/finish')).json()).jobId;};
  const insert=await make('ad.mov','insert'); const claim=await(await queue.claim()).json();await queue.renderer(new Request('https://video/ready',{method:'POST',headers:{'X-Render-Lease':claim.lease}}),'/'+insert+'/ready');
  const job=await make('wrong.mov','source'),other=await make('keep.mov','source'); const url='jobs/'+job+'/delete';
  assert.equal((await read()).quota.available,700000000-15);assert.equal((await call(url,{},'incorrect')).status,401);
  assert.equal((await call('jobs/'+insert+'/delete')).status,404);assert.equal((await call(url)).status,200);assert.equal((await call(url)).status,200);
  const state=await read();assert.equal(state.quota.available,700000000-10);assert.equal(state.insert.name,'ad.mov');assert.ok(state.jobs.some(j=>j.id===String(other)));assert.ok(!state.jobs.some(j=>j.id===String(job)));
  const leased=await(await queue.claim()).json();assert.equal(leased.id,other);assert.equal((await call('jobs/'+other+'/delete')).status,200);assert.equal(queue.leased(other,leased.lease),null);assert.equal((await read()).quota.available,700000000-5);
  const ready=await make('ready.mov','source');const r=await(await queue.claim()).json();await queue.renderer(new Request('https://video/ready',{method:'POST',headers:{'X-Render-Lease':r.lease,'Content-Type':'video/mp4','Content-Length':'5'},body:new Uint8Array(5)}),'/'+ready+'/ready');
  assert.equal((await queue.preview(String(ready))).status,200);assert.equal((await call('jobs/'+ready+'/delete')).status,200);assert.equal((await queue.preview(String(ready))).status,404);assert.equal((await read()).quota.available,700000000-5);
});


test('manual MP4 moves straight to private ready preview without a renderer or reserved source',async t=>{
  const {env,queue,read}=fixture(t,{VIDEO_OWNER_IDS:'7',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',VIDEO_PREVIEW_STORAGE:'sqlite',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  const upload=(path,body,raw=false)=>worker.fetch(new Request(root+'/api/marketing/upload'+path,{method:body===undefined?'GET':'POST',headers:{'X-App-Request':'digital-goods','X-App-Password':password,'Content-Type':raw?'application/octet-stream':'application/json'},...(body===undefined?{}:{body:raw?body:JSON.stringify(body)})}),env);
  assert.equal((await read()).rendererOnline,false);
  assert.equal((await upload('/start',{size:30000001,name:'local.mp4',kind:'ready'})).status,400);
  const bytes=new Uint8Array(600000).map((_,i)=>i%251);bytes.set([0,0,0,24,102,116,121,112],0);
  const start=await(await upload('/start',{size:bytes.length,name:'local.mp4',kind:'ready'})).json(),p='/'+start.uploadId;
  assert.equal((await upload(p+'/chunk/0',bytes.slice(0,524288),true)).status,200);
  assert.equal((await upload(p+'/chunk/1',bytes.slice(524288),true)).status,200);
  const result=await(await upload(p+'/finish',{})).json();assert.ok(result.jobId);
  assert.equal((await(await upload(p+'/finish',{})).json()).jobId,result.jobId);
  const state=await read();assert.equal(state.jobs.find(j=>j.id===String(result.jobId)).status,'ready');assert.equal(state.quota.available,700000000);
  const preview=await queue.preview(String(result.jobId));assert.equal(preview.status,200);assert.deepEqual(new Uint8Array(await preview.arrayBuffer()),bytes);
  assert.equal((await queue.claim()).status,204);assert.equal((await read()).rendererOnline,true);
});


test('heartbeat keeps active renderer online and extends only current lease; expired leases are retried',async t=>{
  const {env,queue,read}=fixture(t,{VIDEO_RENDERER_MODE:'pull',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  const req=(path,lease=null,token=env.VIDEO_RENDERER_SECRET)=>worker.fetch(new Request(root+'/internal/video-renderer'+path,{
    method:'POST',headers:{Authorization:'Bearer '+token,'X-Render-Heartbeat':'v1',...(lease?{'X-Render-Lease':lease}:{})}
  }),env);
  await hook(env,1,{caption:'/insert'});
  const initial=await (await req('/claim')).json();
  const [before]=queue.sql('SELECT expires from leases WHERE id=1');
  assert.ok(before.expires-Date.now()<=120000);
  queue.sql('UPDATE renderer_state SET lastSeen=? WHERE id=1',Date.now()-62000);
  queue.sql('UPDATE leases SET expires=? WHERE id=1',Date.now()+1000);
  assert.equal((await read()).rendererOnline,false);
  assert.equal((await req('/1/heartbeat',initial.lease,'wrong')).status,403);
  assert.equal((await req('/1/heartbeat','00000000-0000-0000-0000-000000000000')).status,409);
  assert.equal((await req('/1/heartbeat',initial.lease)).status,204);
  assert.equal((await read()).rendererOnline,true);
  const [after]=queue.sql('SELECT expires FROM leases WHERE id=1');
  assert.ok(after.expires>Date.now()+118000);
  assert.equal((await req('/claim')).status,204);
  queue.sql('UPDATE leases SET expires=? WHERE id=1',Date.now()-1);
  const reclaimed=await (await req('/claim')).json();
  assert.equal(reclaimed.id,initial.id);assert.notEqual(reclaimed.lease,initial.lease);
  assert.equal((await req('/1/heartbeat',initial.lease)).status,409);
  assert.equal((await req('/1/ready',initial.lease)).status,409);
  assert.equal((await req('/1/retry',reclaimed.lease)).status,204);
  assert.equal((await req('/claim')).status,204);
  queue.sql('UPDATE leases SET expires=0 WHERE id=1');
  const third=await (await req('/claim')).json();assert.equal(third.id,1);
  assert.equal((await req('/1/ready',third.lease)).status,204);
});


test('direct 21 MiB MOV, real renderer process restart and cached insert/output recovery', {skip:!process.env.VIDEO_E2E_INPUT_DIR}, async t=>{
  const {createServer}=await import('node:http');
  const {Readable}=await import('node:stream');
  const {readFile,mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {join}=await import('node:path');
  const {env,queue,read}=fixture(t,{VIDEO_OWNER_IDS:'7',VIDEO_TELEGRAM_MODE:'poll',VIDEO_RENDERER_MODE:'pull',VIDEO_PREVIEW_STORAGE:'sqlite',VIDEO_RENDERER_SECRET:'separate-renderer-key-32-chars-or-more'});
  delete env.VIDEO_PREVIEWS;
  const dir=process.env.VIDEO_E2E_INPUT_DIR;
  const work=await mkdtemp(join(tmpdir(),'zlotun-test-'));t.after(()=>rm(work,{recursive:true,force:true}));
  const upload=(path,body,raw=false)=>worker.fetch(new Request(root+'/api/marketing/upload'+path,{method:'POST',headers:{'X-App-Request':'digital-goods','X-App-Password':password,'Content-Type':raw?'application/octet-stream':'application/json'},body:raw?body:JSON.stringify(body)}),env);
  const insert=await readFile(join(dir,'demo-alpha.mov'));
  // Valid MOV free atom pads synthetic media over Telegram's cloud limit without adding content.
  const pad=Buffer.alloc(21*1024*1024-insert.length);pad.writeUInt32BE(pad.length,0);pad.write('free',4);
  const big=Buffer.concat([insert,pad]);
  const submit=async(name,kind,bytes)=>{
    const info=await(await upload('/start',{size:bytes.length,name,kind})).json();assert.ok(info.uploadId);
    for(let i=0;i<Math.ceil(bytes.length/info.chunkSize);i++)assert.equal((await upload('/'+info.uploadId+'/chunk/'+i,bytes.subarray(i*info.chunkSize,(i+1)*info.chunkSize),true)).status,200);
    const res=await upload('/'+info.uploadId+'/finish',{});assert.equal(res.status,200);return (await res.json()).jobId;
  };
  await submit('advert.mov','insert',big);
  const src=await readFile(join(dir,'demo-source.mp4'));
  const job=await submit('source.mp4','source',src);
  let dropped=false,adDownloads=0,sourceDownloads=0;
  const server=createServer(async(req,res)=>{
    try{
      if(req.url.endsWith('/ad-data'))adDownloads++;
      if(req.url.endsWith('/'+job+'/source-data'))sourceDownloads++;
      if(req.url.endsWith('/'+job+'/ready')&&!dropped){dropped=true;queue.sql('UPDATE leases SET expires=0 WHERE id=?',job);res.writeHead(409).end();return;}
      const response=await worker.fetch(new Request(root+req.url,{method:req.method,headers:req.headers,...(req.method==='POST'?{body:Readable.toWeb(req),duplex:'half'}:{})}),env);
      res.writeHead(response.status,Object.fromEntries(response.headers));if(response.body)Readable.fromWeb(response.body).pipe(res);else res.end();
    }catch{res.writeHead(500).end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const port=server.address().port;
  const code=`from telegram_poller import PollingRenderer, NoRedirect\nfrom pathlib import Path\nimport urllib.request,os\nc=PollingRenderer.__new__(PollingRenderer)\nc.base='http://127.0.0.1:${port}/internal/video-renderer'\nc.secret='separate-renderer-key-32-chars-or-more'\nc.opener=urllib.request.build_opener(NoRedirect())\nc.work_root=Path(os.environ['VIDEO_WORK_ROOT'])\nassert c.step()`;
  const run=async()=>{const p=spawn('python',['-c',code],{cwd:'video',stdio:'ignore',env:{...process.env,VIDEO_WORK_ROOT:work}});const [exit]=await once(p,'exit');assert.equal(exit,0);};
  await run();assert.equal((await read()).insertConfigured,true);
  await run();assert.equal(dropped,true);assert.equal(adDownloads,1);assert.equal(sourceDownloads,1);
  await run();assert.equal(adDownloads,1);assert.equal(sourceDownloads,1);
  const completed=(await read()).jobs.find(x=>x.id===String(job));assert.equal(completed.status,'ready');
  const output=await worker.fetch(new Request(root+completed.previewUrl,{headers:{'X-App-Request':'digital-goods','X-App-Password':password}}),env);
  assert.equal(output.status,200);assert.equal(Buffer.from((await output.bytes()).slice(4,8)).toString(),'ftyp');
});
