export const owners = env => String(env.VIDEO_OWNER_IDS || '').split(',').map(s => s.trim()).filter(s => /^[1-9]\d{0,15}$/.test(s));

export const pullMode = env => env.VIDEO_RENDERER_MODE === 'pull';
const rendererSecret = env => /^[\w-]{32,256}$/.test(env.VIDEO_RENDERER_SECRET || '') &&
  ![env.APP_PASSWORD, env.VIDEO_WEBHOOK_SECRET, env.VIDEO_BOT_TOKEN].includes(env.VIDEO_RENDERER_SECRET);

function queue(env) {
  const bot = /^(\d+):[\w-]+$/.exec(env.VIDEO_BOT_TOKEN || '');
  if (!bot || !(env.APP_PASSWORD?.length >= 16) || !env.VIDEO_QUEUE || (!env.VIDEO_PREVIEWS && !(pullMode(env) && env.VIDEO_PREVIEW_STORAGE === 'sqlite')) || !owners(env).length ||
      !/^[\w-]{16,256}$/.test(env.VIDEO_WEBHOOK_SECRET || '') ||
      env.VIDEO_WEBHOOK_SECRET === env.APP_PASSWORD || (pullMode(env) && !rendererSecret(env))) return null;
  return env.VIDEO_QUEUE.getByName('telegram-' + bot[1]);
}

export async function marketingStatus(env) {
  const service = queue(env);
  if (!service) return {connected:false, insertConfigured:false, jobs:[]};
  const response = await service.fetch('https://video/status');
  if (!response.ok) throw new Error('Queue unavailable');
  return response.json();
}

export async function marketingPreview(env,id,range) {
  const service = queue(env);
  if (!service) return new Response(null,{status:404});
  return service.fetch('https://video/preview/'+id,{headers:range ? {Range:range} : {}});
}

export async function videoWebhook(req, env, equalSecret, readJson) {
  if (req.method !== 'POST') return new Response(null, {status:405});
  const service = queue(env);
  if (!service) return new Response(null, {status:503});
  const secret = req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!await equalSecret(secret, env.VIDEO_WEBHOOK_SECRET)) return new Response(null, {status:403});
  const update = await readJson(req);
  const msg = update?.message, owner = msg?.from?.id;
  // Acknowledge ignored updates so Telegram does not keep redelivering them.
  const ignored = new Response(null, {status:204});
  if (!Number.isSafeInteger(owner) || msg.from.is_bot || msg.chat?.type !== 'private' ||
      msg.chat.id !== owner || !owners(env).includes(String(owner)) ||
      !Number.isSafeInteger(update.update_id) || update.update_id < 0 ||
      !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0) return ignored;
  const file = msg.video || msg.document;
  const caption = String(msg.caption || '').trim(), insert = caption === '/insert';
  if (!file || (!insert && caption.startsWith('/')) ||
      !/^[\w-]{1,512}$/.test(file.file_id || '') ||
      !Number.isSafeInteger(file.file_size) || file.file_size <= 0 || file.file_size > 20_000_000 ||
      !(file.mime_type === 'video/mp4' || file.mime_type === 'video/quicktime' ||
        /\.(mov|mp4)$/i.test(file.file_name || ''))) return ignored;
  return service.fetch('https://video/enqueue', {method:'POST', body:JSON.stringify({
    id:update.update_id, owner:String(owner), message:msg.message_id,
    name:String(file.file_name || 'Видео ' + msg.message_id).slice(0,100),
    file:file.file_id, insert,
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
  if (!((path === '/claim' && req.method === 'POST') ||
    (/^\/\d{1,16}\/(source|ad)$/.test(path) && req.method === 'GET') ||
    (/^\/\d{1,16}\/(ready|failed)$/.test(path) && req.method === 'POST'))) return denied(404);
  const headers = new Headers();
  for (const name of ['X-Render-Lease','Content-Type','Content-Length']) {
    const value = req.headers.get(name); if (value) headers.set(name,value);
  }
  const response = await service.fetch(new Request('https://video/renderer'+path, {
    method:req.method, headers, ...(req.method === 'POST' && req.body ? {body:req.body,duplex:'half'} : {})
  }));
  const result = new Response(response.body,response);
  result.headers.set('Cache-Control','no-store');
  return result;
}
