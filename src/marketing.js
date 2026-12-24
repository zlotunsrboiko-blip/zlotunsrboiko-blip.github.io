export const owners = env => String(env.VIDEO_OWNER_IDS || '').split(',').map(s => s.trim()).filter(s => /^[1-9]\d{0,15}$/.test(s));

function queue(env) {
  const bot = /^(\d+):[\w-]+$/.exec(env.VIDEO_BOT_TOKEN || '');
  if (!bot || !(env.APP_PASSWORD?.length >= 16) || !env.VIDEO_QUEUE || !env.VIDEO_PREVIEWS || !owners(env).length ||
      !/^[\w-]{16,256}$/.test(env.VIDEO_WEBHOOK_SECRET || '') ||
      env.VIDEO_WEBHOOK_SECRET === env.APP_PASSWORD) return null;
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
