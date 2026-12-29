export const owners = env => String(env.VIDEO_OWNER_IDS || '').split(',').map(s => s.trim()).filter(s => /^[1-9]\d{0,15}$/.test(s));

export const pullMode = env => env.VIDEO_RENDERER_MODE === 'pull';
export const telegramPollMode = env => env.VIDEO_TELEGRAM_MODE === 'poll';
const POLL_DOMAIN='ZlotunVideoStudio/telegram-poll/v1';
export async function pollCredential(token,domain=POLL_DOMAIN) {
  const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(token),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(domain))),n=>n.toString(16).padStart(2,'0')).join('');
}
export const webhookCredential=token=>pollCredential(token,'ZlotunVideoStudio/telegram-webhook/v1');
const rendererSecret = env => /^[\w-]{32,256}$/.test(env.VIDEO_RENDERER_SECRET || '') &&
  ![env.APP_PASSWORD, env.VIDEO_WEBHOOK_SECRET, env.VIDEO_BOT_TOKEN].includes(env.VIDEO_RENDERER_SECRET);

function queue(env) {
  const bot = /^(\d+):[\w-]+$/.exec(env.VIDEO_BOT_TOKEN || '');
  if (!bot || !(env.APP_PASSWORD?.length >= 16) || !env.VIDEO_QUEUE || (!env.VIDEO_PREVIEWS && !(pullMode(env) && env.VIDEO_PREVIEW_STORAGE === 'sqlite')) ||
      !/^[\w-]{16,256}$/.test(env.VIDEO_WEBHOOK_SECRET || '') ||
      env.VIDEO_WEBHOOK_SECRET === env.APP_PASSWORD || (pullMode(env) && !rendererSecret(env))) return null;
  return env.VIDEO_QUEUE.getByName('telegram-' + bot[1]);
}

// Reuse existing cron without gating orders or inventory on Telegram availability.
export async function checkVideoHealth(env) {
  if(!pullMode(env)||!telegramPollMode(env))return;
  const service=queue(env);
  if(!service)return;
  const r=await service.fetch('https://video/health',{method:'POST'});
  if(!r.ok)throw Error('Video health check failed');
}

export async function marketingStatus(env) {
  const service = queue(env);
  if (!service) return {connected:false, insertConfigured:false, jobs:[]};
  const response = await service.fetch('https://video/status');
  if (!response.ok) throw new Error('Queue unavailable');
  return response.json();
}

// Called only from the already authenticated admin API, never from a public bot command.
export async function marketingPair(env) {
  const service = queue(env);
  if (!service) return Response.json({error:'Не настроены секреты Telegram/рендера.'},{status:503});
  return service.fetch('https://video/pair', {method:'POST'});
}

export async function marketingBuffer(env,path,input) {
  const service=queue(env);
  if(!service)return Response.json({error:'Видеокабинет недоступен.'},{status:503});
  return service.fetch('https://video/buffer/'+path,input===undefined?{method:'GET'}:{method:'POST',body:JSON.stringify(input)});
}

export async function marketingDelete(env,id) {
  const service=queue(env);
  if(!service)return Response.json({error:'Видеокабинет недоступен.'},{status:503});
  return service.fetch('https://video/jobs/'+id+'/delete',{method:'POST'});
}

export async function marketingPreview(env,id,range) {
  const service = queue(env);
  if (!service) return new Response(null,{status:404});
  return service.fetch('https://video/preview/'+id,{headers:range ? {Range:range} : {}});
}

export const DIRECT_CHUNK=512*1024;
async function readDirectChunk(req){
  if(Number(req.headers.get('Content-Length')||0)>DIRECT_CHUNK||!req.body)return null;
  const reader=req.body.getReader(),pieces=[];let total=0;
  try{
    while(true){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;
      if(total>DIRECT_CHUNK){await reader.cancel();return null;}pieces.push(value);}
  }finally{reader.releaseLock();}
  if(!total)return null;
  const data=new Uint8Array(total);let offset=0;
  for(const piece of pieces){data.set(piece,offset);offset+=piece.byteLength;}
  return data;
}
export async function marketingDirectUpload(req,env,readJson){
  const unavailable=()=>Response.json({error:'Прямая загрузка недоступна на текущей конфигурации.'},{status:503});
  const service=queue(env);
  if(!service||!pullMode(env)||!telegramPollMode(env)||env.VIDEO_PREVIEW_STORAGE!=='sqlite')return unavailable();
  const path=new URL(req.url).pathname.slice('/api/marketing/upload'.length);
  if(path==='/quota'&&req.method==='GET')return service.fetch('https://video/upload/quota');
  if(path==='/start'&&req.method==='POST')return service.fetch('https://video/upload/start',{method:'POST',body:JSON.stringify(await readJson(req))});
  const uuid='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
  if(new RegExp('^/'+uuid+'/(finish|abort)$').test(path)&&req.method==='POST')
    return service.fetch('https://video/upload'+path,{method:'POST'});
  if(new RegExp('^/'+uuid+'/chunk/\\d{1,5}$').test(path)&&req.method==='POST'){
    if(!req.headers.get('Content-Type')?.startsWith('application/octet-stream'))
      return Response.json({error:'Ожидается бинарный фрагмент.'},{status:400});
    const bytes=await readDirectChunk(req);
    if(bytes===null)return Response.json({error:'Некорректный размер фрагмента.'},{status:413});
    return service.fetch('https://video/upload'+path,{method:'POST',body:bytes});
  }
  return Response.json({error:'Маршрут загрузки не найден.'},{status:404});
}

export async function videoWebhook(req, env, equalSecret, readJson) {
  if (req.method !== 'POST') return new Response(null, {status:405});
  const service = queue(env);
  if (!service) return new Response(null, {status:503});
  const secret = req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if(telegramPollMode(env)) {
    const enabled=await service.fetch('https://video/poll/webhook-state');
    if(enabled.status!==204)return new Response(null,{status:404});
    if(!await equalSecret(secret,await webhookCredential(env.VIDEO_BOT_TOKEN)))return new Response(null,{status:403});
  } else if (!await equalSecret(secret, env.VIDEO_WEBHOOK_SECRET)) return new Response(null, {status:403});
  return forwardUpdate(service,await readJson(req));
}

export async function videoTelegramPoll(req,env,equalSecret,readJson) {
  const denied=status=>new Response(null,{status,headers:{'Cache-Control':'no-store'}});
  if (!telegramPollMode(env)) return denied(404);
  const service=queue(env);
  if (!service) return denied(503);
  const path=new URL(req.url).pathname.slice('/internal/telegram-poll'.length);
  const auth=req.headers.get('Authorization')||'';
  if(path==='/bootstrap' && req.method==='POST') {
    if (!rendererSecret(env)||!await equalSecret(auth,'Bearer '+env.VIDEO_RENDERER_SECRET))return denied(403);
    return service.fetch('https://video/poll/bootstrap',{method:'POST'});
  }
  if(path==='/recover'&&req.method==='POST') {
    const proof=await readJson(req);
    return service.fetch('https://video/poll/recover',{method:'POST',body:JSON.stringify(proof)});
  }
  if (!await equalSecret(auth,'Bearer '+await pollCredential(env.VIDEO_BOT_TOKEN)))return denied(403);
  if (path==='/updates'&&req.method==='POST') {
    if((await service.fetch('https://video/poll/poll-state')).status!==204)return denied(409);
    return forwardUpdate(service,await readJson(req));
  }
  if(/^\/notifications\/\d{1,16}\/ack$/.test(path)&&req.method==='POST'){
    const ack=req.body&&req.headers.get('Content-Type')?.startsWith('application/json') ? await readJson(req) : {};
    return service.fetch('https://video/poll'+path,{method:'POST',body:JSON.stringify(ack)});
  }
  if ((['/ready','/prepare-webhook','/confirm-webhook','/restore-poll'].includes(path)&&req.method==='POST') || (path==='/notifications'&&req.method==='GET'))
    return service.fetch('https://video/poll'+path,{method:req.method});
  return denied(404);
}

async function forwardUpdate(service,update) {
  const msg = update?.message, owner = msg?.from?.id;
  // Acknowledge ignored updates so Telegram does not keep redelivering them.
  const ignored = new Response(null, {status:204});
  if (!Number.isSafeInteger(owner) || owner <= 0 || msg.from.is_bot || msg.chat?.type !== 'private' ||
      msg.chat.id !== owner || !Number.isSafeInteger(update.update_id) || update.update_id < 0 ||
      !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0) return ignored;
  const text=String(msg.text || '').trim().slice(0,128);
  const buttons={'Заменить рекламу':'/insert','Статус':'/status','Отмена':'/cancel'};
  const command=Object.hasOwn(buttons,text)?buttons[text]:text;
  if (command.startsWith('/')) return service.fetch('https://video/command',{method:'POST',body:JSON.stringify({
    id:update.update_id,owner:String(owner),command
  })});
  const file = msg.video || msg.document;
  const caption = String(msg.caption || '').trim(), insert = caption === '/insert';
  if (!file || (!insert && caption.startsWith('/'))) return ignored;
  let error = null;
  if (!Number.isSafeInteger(file.file_size) || file.file_size <= 0) error = 'unknown_size';
  else if (file.file_size > 20 * 1024 * 1024) error = 'source_size';
  else if (!(msg.video || file.mime_type === 'video/mp4' || file.mime_type === 'video/quicktime' ||
        /\.(mov|mp4)$/i.test(file.file_name || ''))) error = 'format';
  else if (!/^[\w-]{1,512}$/.test(file.file_id || '')) error = 'invalid_file';
  const group = !insert && /^\d{1,32}$/.test(msg.media_group_id || '') ? String(msg.media_group_id) : null;
  // file_unique_id is stable across Telegram deliveries. Never persist or expose the raw reference.
  const sourceKey=!error&&!insert&&/^[\w-]{1,512}$/.test(file.file_unique_id||'')
    ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(file.file_unique_id))),
      n=>n.toString(16).padStart(2,'0')).join('') : null;
  return service.fetch('https://video/enqueue', {method:'POST', body:JSON.stringify({
    id:update.update_id, owner:String(owner), message:msg.message_id,
    sentAt:Number.isSafeInteger(msg.date)?msg.date*1000:null,sourceKey,
    name:String(file.file_name || 'Видео ' + msg.message_id).replace(/[\x00-\x1f\x7f]/g,' ').slice(0,100),
    file:error?null:file.file_id, insert, group, error,
  })});
}

// No Telegram credential is sent to the remote renderer. It can only claim a single job,
// download the leased inputs, and submit its preview via this independent secret.
export async function videoRenderer(req, env, equalSecret) {
  const denied = status => new Response(null, {status, headers:{'Cache-Control':'no-store'}});
  if (!pullMode(env) || !rendererSecret(env)) return denied(404);
  if (!await equalSecret(req.headers.get('Authorization') || '', 'Bearer '+env.VIDEO_RENDERER_SECRET)) return denied(403);
  const service = queue(env);
  if (!service) return denied(503);
  const path = new URL(req.url).pathname.slice('/internal/video-renderer'.length);
  if (!((path === '/claim' && req.method === 'POST') || (path==='/diagnostics'&&req.method==='GET') ||
    (/^\/\d{1,16}\/(source|ad|source-id|ad-id|source-data|ad-data)$/.test(path) && req.method === 'GET') ||
    (/^\/\d{1,16}\/(ready|failed|progress|retry|heartbeat)$/.test(path) && req.method === 'POST'))) return denied(404);
  if (/\/(failed|progress|retry|heartbeat)$/.test(path) && Number(req.headers.get('Content-Length') || 0)>512) return denied(413);
  const headers = new Headers();
  for (const name of ['X-Render-Lease','X-Render-Heartbeat','Content-Type','Content-Length']) {
    const value = req.headers.get(name); if (value) headers.set(name,value);
  }
  const response = await service.fetch(new Request('https://video/renderer'+path, {
    method:req.method, headers, ...(req.method === 'POST' && req.body ? {body:req.body,duplex:'half'} : {})
  }));
  const result = new Response(response.body,response);
  result.headers.set('Cache-Control','no-store');
  return result;
}
