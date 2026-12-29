import {VideoBuffer} from './video-buffer.js';
import {owners, pullMode, telegramPollMode, DIRECT_CHUNK} from './marketing.js';

// Workers Free: 1 GB per SQLite DO. Leave 300 MB for previews (up to 100 MB), DB overhead and metadata.
const DIRECT_QUOTA=700_000_000;
const UPLOAD_TTL=24*60*60*1000;
const ERROR_TEXT = Object.freeze({
  unknown_size:'Telegram не указал размер файла. Отправьте видео как MP4 или MOV.',
  source_size:'Облачный Telegram Bot API (getFile) позволяет скачать не более 20 МБ (20 971 520 байт). Загрузите оригинал напрямую в разделе «Реклама». Ограничение относится к размеру, а не длительности.',
  format:'Формат не поддерживается. Нужен MP4 или MOV.',
  invalid_file:'Telegram передал некорректный файл. Пришлите его повторно.',
  missing_insert:'Нет проверенной рекламной вставки. Отправьте /insert и затем один MOV или MP4. Большой файл загрузите через «Рекламу».',
  invalid_source:'Видео повреждено, нет видеопотока или формат/разрешение превышают возможности текущего рендерера (до 8,85 млн пикселей/кадр).',
  invalid_insert:'Вставка повреждена, нет видеопотока или формат/разрешение превышают возможности текущего рендерера (до 8,85 млн пикселей/кадр).',
  output_size:'Результат не помещается в лимит 30 МБ. Сожмите исходник или уменьшите разрешение.',
  render_timeout:'Рендерер не завершил обработку за 4 минуты текущего вычислительного сеанса. Уменьшите разрешение или повторите после увеличения вычислительных ресурсов.',
  render:'Ошибка кодирования видео. Попробуйте перекодировать исходник в MP4 H.264.',
  download:'Не удалось скачать видео из Telegram. Пришлите файл повторно.',
  storage:'Хранилище результатов заполнено (до 100 МБ в тестовом режиме).',
  retries:'Рендерер недоступен или связь прерывалась после трёх попыток. Попробуйте позже.',
  owner:'Доступ владельца изменился.',
});
const errorText = code => Object.hasOwn(ERROR_TEXT,code) ? ERROR_TEXT[code] : ERROR_TEXT.render;
const WEBHOOK_URL='https://digital-goods-service.zlotunsr-boiko.workers.dev/webhooks/marketing/telegram';
// Public key only, pinned for the explicitly authorized short-lived cloud bootstrap.
// The corresponding private key is not in this repository or Cloudflare.
const BOOTSTRAP_SPKI='MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAupqT9/SsQzly4IhfeKEqqczJM67uHpdfg6SlwUhCnsfYdiCGscl8MUL0IU+bcJvgTAvWdUKOgQBbg8tpLVP4KU55Atx/QRFHVdBz9p+NfmeQ1hln2B0pljmVM9OBej0tNlv5qJTAQMoxRqVASKf66aSSCwn6XWKnc1ri++e0bN7Ii867Tu5uIRNVvULryz3ReERtobm6Ab/F041+Yk6bXdzKmr3qruyFqxhYANTk80jDcUtRChefB1QkTTuiPdQretvrj00FRuO6zAQWM+dGIkKfHnN73IttJMj6T4iE9GXHb2A8hwwWTq2eoo1E8rqwa5A5FaSDK5Zl0eXziPo19QIDAQAB';
const BOOTSTRAP_GENERATION='recovery-v2';
const RECOVERY_DOMAIN='ZlotunVideoStudio/renderer-recovery/v2';
export async function encryptBotToken(token,spki=BOOTSTRAP_SPKI) {
  const bytes=Uint8Array.from(atob(spki),n=>n.charCodeAt(0));
  const key=await crypto.subtle.importKey('spki',bytes,{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']);
  const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:'RSA-OAEP'},key,new TextEncoder().encode(token)));
  return btoa(String.fromCharCode(...ciphertext));
}

export async function verifyBootstrapProof(input,spki=BOOTSTRAP_SPKI,now=Date.now()) {
  if(!Number.isSafeInteger(input?.timestamp)||Math.abs(now-input.timestamp)>60000||
    !/^[a-f0-9]{32}$/.test(input?.nonce||'')||!/^[-A-Za-z0-9+/]{342}==$/.test(input?.signature||''))return false;
  try {
    const key=await crypto.subtle.importKey('spki',Uint8Array.from(atob(spki),n=>n.charCodeAt(0)),
      {name:'RSA-PSS',hash:'SHA-256'},false,['verify']);
    const sig=Uint8Array.from(atob(input.signature),n=>n.charCodeAt(0));
    const message=new TextEncoder().encode(RECOVERY_DOMAIN+'\n'+input.timestamp+'\n'+input.nonce);
    return await crypto.subtle.verify({name:'RSA-PSS',saltLength:32},key,sig,message);
  }catch{return false;}
}
const ignored=()=>new Response(null,{status:204});
const TG_FAILURES=Object.freeze({
  timeout:'Telegram не ответил за отведённое время. Повторите попытку.',
  network:'Cloudflare не смог соединиться с api.telegram.org.',
  format:'Telegram вернул некорректный ответ.',
  auth:'Telegram отклонил токен бота (401/404). Проверьте VIDEO_BOT_TOKEN в секретах.',
  forbidden:'Telegram отказал в доступе к боту (403).',
  rate:'Telegram ограничил частоту запросов (429). Повторите позднее.',
  url:'Telegram не может использовать адрес вебхука (DNS, HTTPS или порт).',
  secret:'Telegram отклонил секрет вебхука. Проверьте VIDEO_WEBHOOK_SECRET.',
  server:'Telegram временно недоступен (5xx). Повторите позднее.',
  bad_request:'Telegram отклонил параметры вебхука (400).',
  wrong_bot:'Токен относится не к ZlotunVideoStudioBot. Проверьте секрет, не публикуя его.',
  unregistered:'Telegram не подтвердил зарегистрированный HTTPS-адрес вебхука.',
  unknown:'Не удалось подтвердить подключение Telegram.'
});
class TelegramFailure extends Error {
  constructor(stage,code) { super(stage+' · '+TG_FAILURES[code]);this.stage=stage;this.code=code; }
}
function telegramFailure(stage,status,description='') {
  if(status===401||status===404)return new TelegramFailure(stage,'auth');
  if(status===403)return new TelegramFailure(stage,'forbidden');
  if(status===429)return new TelegramFailure(stage,'rate');
  if(status>=500)return new TelegramFailure(stage,'server');
  if(status===400){
    const value=typeof description==='string'?description.toLowerCase():'';
    if(/secret.token|secret token|secret_token/.test(value))return new TelegramFailure(stage,'secret');
    if(/webhook|https|dns|resolve|certificate|ssl|port|host|url/.test(value))return new TelegramFailure(stage,'url');
    return new TelegramFailure(stage,'bad_request');
  }
  return new TelegramFailure(stage,'unknown');
}
async function digest(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),
    n=>n.toString(16).padStart(2,'0')).join('');
}

// One SQLite-backed Durable Object per bot. No sales bindings or shared cron.
export function videoWarnings(age,upload,preview,old=0){
  const flags=Number(age>=300000 || ((old&1)!==0 && age>60000)) |
    storageFlag(upload,2,old) | storageFlag(preview,4,old);
  const added=flags&~old,lines=[];
  if(added&1)lines.push('Монтаж на ПК не отвечает больше пяти минут. Проверьте питание, интернет и задачу ZlotunVideoWorker. Повторно присылать видео не нужно.');
  if((old&1)&&!(flags&1))lines.push('Монтаж на ПК снова доступен.');
  for(const [bit,q,label] of [[2,upload,'Загрузки'],[4,preview,'Готовые видео']]){
    if(added&bit)lines.push(label+' · занято '+Math.floor(100*(q.capacity-q.available)/q.capacity)+'%. Свободно '+Math.floor(q.available/1000000)+' МБ.');
  }
  if(added&4)lines.push('Сохраните нужные ролики и удалите только выбранные в разделе «Реклама».');
  return {flags,lines};
}
function storageFlag(q,bit,old){
  if(!q||!(q.capacity>0))return 0;
  // Warn at 80%, re-arm below 75%.
  return q.available*100<=q.capacity*((old&bit)?25:20)?bit:0;
}

export class VideoQueue {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = (query, ...values) => ctx.storage.sql.exec(query, ...values);
    this.sql(`CREATE TABLE IF NOT EXISTS clips (
      id INTEGER PRIMARY KEY, owner TEXT, message INTEGER, name TEXT, createdAt TEXT,
      file TEXT, isInsert INTEGER, status TEXT, UNIQUE(owner,message))`);
    const columns=[...this.sql('PRAGMA table_info(clips)')].map(c=>c.name);
    for (const [name,definition] of [['groupKey','TEXT'],['progress','INTEGER NOT NULL DEFAULT 0'],['error','TEXT']])
      if (!columns.includes(name)) this.sql('ALTER TABLE clips ADD COLUMN '+name+' '+definition);
    this.sql('CREATE TABLE IF NOT EXISTS pairing (id INTEGER PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS paired_owner (id INTEGER PRIMARY KEY, owner TEXT NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS commands (id INTEGER PRIMARY KEY)');
    this.sql('CREATE TABLE IF NOT EXISTS insert_mode (owner TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS renderer_state (id INTEGER PRIMARY KEY,lastSeen INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS poller_state (id INTEGER PRIMARY KEY, lastSeen INTEGER NOT NULL, bootstrapped INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS bootstrap_generations (generation TEXT PRIMARY KEY, completed INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS bootstrap_proofs (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS bridge_delivery (id INTEGER PRIMARY KEY, mode TEXT NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, text TEXT NOT NULL)');
    if(![...this.sql('PRAGMA table_info(notifications)')].some(c=>c.name==='statusKey'))
      this.sql('ALTER TABLE notifications ADD COLUMN statusKey TEXT');
    this.sql('CREATE TABLE IF NOT EXISTS telegram_status_messages (owner TEXT NOT NULL, statusKey TEXT NOT NULL, messageId INTEGER NOT NULL, PRIMARY KEY(owner,statusKey))');
    this.sql('CREATE INDEX IF NOT EXISTS queue_status ON clips(status,createdAt)');
    this.sql('CREATE TABLE IF NOT EXISTS inserts (owner TEXT PRIMARY KEY, message INTEGER, file TEXT)');
    this.sql('CREATE TABLE IF NOT EXISTS leases (id INTEGER PRIMARY KEY, nonce TEXT, expires INTEGER, attempts INTEGER, previewKey TEXT)');
    this.sql('CREATE TABLE IF NOT EXISTS render_stages (id INTEGER PRIMARY KEY, stage TEXT NOT NULL, updatedAt INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS direct_uploads (uploadId TEXT PRIMARY KEY, owner TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, touchedAt INTEGER NOT NULL, jobId INTEGER NOT NULL UNIQUE)');
    this.sql('CREATE TABLE IF NOT EXISTS direct_chunks (uploadId TEXT NOT NULL, idx INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(uploadId,idx))');
    this.sql('CREATE TABLE IF NOT EXISTS video_health (id INTEGER PRIMARY KEY, version TEXT NOT NULL, flags INTEGER NOT NULL)');
    this.buffer=new VideoBuffer(this);
    if (pullMode(env) && env.VIDEO_PREVIEW_STORAGE === 'sqlite') this.sqlitePreviews=new SQLitePreviewBucket(this.sql);
  }

  ownerIds() {
    const configured=owners(this.env);
    return configured.length ? configured : [...this.sql('SELECT owner FROM paired_owner WHERE id=1')].map(row=>row.owner);
  }

  async telegram(method, payload) {
    let response, data;
    try {
      response=await fetch('https://api.telegram.org/bot'+this.env.VIDEO_BOT_TOKEN+'/'+method,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
        redirect:'error',signal:AbortSignal.timeout(30000)
      });
    } catch (e) {
      throw new TelegramFailure(method,e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'network');
    }
    try { data=await response.json(); } catch { 
      if(!response.ok)throw telegramFailure(method,response.status);
      throw new TelegramFailure(method,'format');
    }
    if (!response.ok || !data?.ok) throw telegramFailure(method,Number(data?.error_code)||response.status,data?.description);
    return data.result;
  }

  reply(owner,text,showMenu=false) {
    return Response.json({method:'sendMessage',chat_id:owner,text,...(showMenu?{
      reply_markup:{keyboard:[[{text:'Заменить рекламу'}],[{text:'Статус'},{text:'Отмена'}]],resize_keyboard:true,
        input_field_placeholder:'Пришлите видео или выберите действие'}
    }:{})});
  }

  insertMode(owner) {
    const row=[...this.sql('SELECT expires FROM insert_mode WHERE owner=?',owner)][0];
    if(!row)return false;
    if(row.expires>Date.now())return true;
    this.sql('DELETE FROM insert_mode WHERE owner=?',owner);
    return false;
  }

  statusKey(j) { return j.groupKey?.startsWith('g:')?j.groupKey:'job:'+j.id; }

  async notify(owner,text,statusKey=null) {
    // Successful render is durable before notification. Telegram failures never destroy a result.
    if (telegramPollMode(this.env)) {
      this.sql('INSERT INTO notifications(owner,text,statusKey) VALUES(?,?,?)',owner,text,statusKey);
      return;
    }
    try { await this.telegram('sendMessage',{chat_id:owner,text}); } catch {}
  }

  pollReady() {
    const row=[...this.sql('SELECT lastSeen FROM poller_state WHERE id=1')][0];
    return !!row&&row.lastSeen>Date.now()-90000;
  }

  bridgeMode() {
    return [...this.sql('SELECT mode FROM bridge_delivery WHERE id=1')][0]?.mode||'poll';
  }

  bootstrapClosed() {
    return [...this.sql('SELECT 1 FROM bootstrap_generations WHERE generation=? AND completed=1',BOOTSTRAP_GENERATION)].length>0;
  }
  closeBootstrap() {
    this.sql('INSERT OR REPLACE INTO bootstrap_generations VALUES(?,1)',BOOTSTRAP_GENERATION);
    this.sql('DELETE FROM bootstrap_proofs');
  }

  async poll(req,path) {
    if(!telegramPollMode(this.env))return new Response(null,{status:404});
    const empty=status=>new Response(null,{status,headers:{'Cache-Control':'no-store'}});
    if(path==='/bootstrap'&&req.method==='POST') {
      if(this.bootstrapClosed())return empty(410);
      const ciphertext=await encryptBotToken(this.env.VIDEO_BOT_TOKEN);
      if(this.bootstrapClosed())return empty(410);
      return Response.json({ciphertext},{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/recover'&&req.method==='POST'){
      if(this.bootstrapClosed())return empty(410);
      let proof;try{proof=await req.json();}catch{return empty(400);}
      if(!await verifyBootstrapProof(proof))return empty(403);
      if(this.bootstrapClosed())return empty(410);
      this.sql('DELETE FROM bootstrap_proofs WHERE expires<?',Date.now());
      if(!this.sql('INSERT OR IGNORE INTO bootstrap_proofs VALUES(?,?)',proof.nonce,Date.now()+120000).rowsWritten)return empty(409);
      const [tokenCiphertext,rendererCiphertext]=await Promise.all([
        encryptBotToken(this.env.VIDEO_BOT_TOKEN),encryptBotToken(this.env.VIDEO_RENDERER_SECRET)
      ]);
      if(this.bootstrapClosed())return empty(410);
      return Response.json({tokenCiphertext,rendererCiphertext},{headers:{'Cache-Control':'no-store'}});
    }
    if(path==='/webhook-state'&&req.method==='GET')return empty(this.bridgeMode().startsWith('webhook')?204:404);
    if(path==='/poll-state'&&req.method==='GET')return empty(this.bridgeMode()==='poll'?204:409);
    if(path==='/prepare-webhook'&&req.method==='POST'){
      this.sql("INSERT OR REPLACE INTO bridge_delivery VALUES(1,'webhook-pending')");
      return empty(204);
    }
    if(path==='/confirm-webhook'&&req.method==='POST'){
      if(!this.bridgeMode().startsWith('webhook'))return empty(409);
      this.sql("INSERT OR REPLACE INTO bridge_delivery VALUES(1,'webhook')");
      this.sql('INSERT OR REPLACE INTO poller_state VALUES(1,?,1)',Date.now());
      this.closeBootstrap();
      return empty(204);
    }
    if(path==='/restore-poll'&&req.method==='POST'){
      this.sql("INSERT OR REPLACE INTO bridge_delivery VALUES(1,'poll')");
      return empty(204);
    }
    if(path==='/ready'&&req.method==='POST'){
      this.sql('INSERT OR REPLACE INTO poller_state VALUES(1,?,1)',Date.now());
      this.closeBootstrap();
      return empty(204);
    }
    if(path==='/notifications'&&req.method==='GET'){
      const owners=this.ownerIds();
      const slots=owners.map(()=>'?').join(',');
      return Response.json(owners.length?[...this.sql(`SELECT n.id,n.owner,n.text,n.statusKey,m.messageId FROM notifications n LEFT JOIN telegram_status_messages m
        ON n.owner=m.owner AND n.statusKey=m.statusKey WHERE n.owner IN (${slots}) ORDER BY n.id LIMIT 20`,...owners)]:[],
        {headers:{'Cache-Control':'no-store'}});
    }
    const match=/^\/notifications\/(\d{1,16})\/ack$/.exec(path);
    if(match&&req.method==='POST'){
      const [row]=this.sql('SELECT owner,statusKey FROM notifications WHERE id=?',match[1]);
      if(row&&this.ownerIds().includes(row.owner)){
        let ack={};try{const raw=await req.text();if(raw)ack=JSON.parse(raw);}catch{return empty(400);}
        if(ack.messageId!=null&&(!Number.isSafeInteger(ack.messageId)||ack.messageId<=0))return empty(422);
        if(row.statusKey&&ack.messageId)this.sql('INSERT OR REPLACE INTO telegram_status_messages VALUES(?,?,?)',row.owner,row.statusKey,ack.messageId);
        this.sql('DELETE FROM notifications WHERE id=?',match[1]);
      }
      return empty(204);
    }
    return empty(404);
  }

  async pair() {
    if (this.ownerIds().length) return Response.json({error:'Бот уже привязан.'},{status:409});
    if(telegramPollMode(this.env)&&this.bridgeMode()!=='webhook'&&!this.pollReady())
      return Response.json({error:'Telegram-приёмщик ещё не вышел на связь. Повторите после запуска.'},{status:503});
    const code=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
    const hashed=await digest(code);
    if (this.ownerIds().length) return Response.json({error:'Бот уже привязан.'},{status:409});
    // Store only the hash. A new request invalidates the previous code.
    this.sql('INSERT OR REPLACE INTO pairing VALUES (1,?,?)',hashed,Date.now()+10*60*1000);
    if(telegramPollMode(this.env)) return Response.json({code,expiresIn:600,botUrl:'https://t.me/ZlotunVideoStudioBot'});
    try {
      const me=await this.telegram('getMe',{});
      if(!me?.is_bot||String(me.username||'').toLowerCase()!=='zlotunvideostudiobot')
        throw new TelegramFailure('getMe','wrong_bot');
      await this.telegram('setWebhook',{url:WEBHOOK_URL,secret_token:this.env.VIDEO_WEBHOOK_SECRET,
        allowed_updates:['message'],max_connections:1,drop_pending_updates:false});
      const info=await this.telegram('getWebhookInfo',{});
      if(info?.url!==WEBHOOK_URL)throw new TelegramFailure('getWebhookInfo','unregistered');
    } catch(e) {
      // Only fixed stage and predefined diagnostic reason; neither Telegram's raw error
      // nor a token, secret or private chat is present in any response/log.
      const current=[...this.sql('SELECT digest FROM pairing WHERE id=1')][0];
      if(current?.digest===hashed)this.sql('DELETE FROM pairing WHERE id=1');
      return Response.json({error:e instanceof TelegramFailure?e.message:TG_FAILURES.unknown},{status:502});
    }
    return Response.json({code,expiresIn:600,botUrl:'https://t.me/ZlotunVideoStudioBot'});
  }

  async command({owner,command,id}) {
    const pairing=/^\/pair ([a-f0-9]{32})$/.exec(command);
    if (pairing && !this.ownerIds().length) {
      const hashed=await digest(pairing[1]);
      const row=[...this.sql('SELECT digest,expires FROM pairing WHERE id=1')][0];
      // Recheck synchronously after hashing so concurrent requests cannot claim ownership.
      if (this.ownerIds().length || !row || row.expires<Date.now() || row.digest!==hashed) return ignored();
      this.sql('INSERT INTO paired_owner VALUES(1,?)',owner);
      this.sql('DELETE FROM pairing WHERE id=1');
      return this.reply(owner,'Бот подключён! Нажмите «Заменить рекламу» или отправьте /insert, затем пришлите вставку одним файлом (MP4/MOV, без фиксированного ограничения длительности). После её проверки пришлите обычное видео или альбом. Ролики останутся в закрытом разделе «Реклама».',true);
    }
    if (!this.ownerIds().includes(owner)) return ignored();
    if (!this.sql('INSERT OR IGNORE INTO commands VALUES(?)',id).rowsWritten) return ignored();
    if (command==='/start' || command==='/help' || pairing)
      return this.reply(owner,'Пришлите MP4/MOV или альбом. Облачный API Telegram допускает скачивание до 20 МБ на файл; фиксированного ограничения длительности нет. «Заменить рекламу» или /insert — следующий файл станет рекламной вставкой. /status — прогресс, /cancel — отменить замену или последнюю пачку, /cancel all — отмена всех незавершённых, /cancel <ID> — конкретный ролик.',true);
    if(command==='/insert'){
      this.sql('INSERT OR REPLACE INTO insert_mode VALUES(?,?)',owner,Date.now()+30*60*1000);
      return this.reply(owner,'Готов к принятию рекламной вставки (30 минут). Пришлите один MP4/MOV любой длительности (до 20 МБ по лимиту облачного API Telegram), подпись не нужна. Чтобы сохранить прозрачность MOV, отправьте его как файл без сжатия. Для больших файлов используйте «Реклама» в кабинете. /cancel — выйти из режима.',true);
    }
    if (command==='/status') {
      const rows=[...this.sql("SELECT * FROM clips WHERE owner=? AND status!='deleted' ORDER BY createdAt DESC,id DESC LIMIT 10",owner)];
      const armed=this.insertMode(owner)?'Ожидаю новую рекламную вставку без подписи.\n':'';
      if (!rows.length) return this.reply(owner,armed+'Очередь пуста.');
      return this.reply(owner,armed+'Последние видео (ID):\n'+rows.map(j=>'#'+j.id+' '+j.name+': '+this.label(j)+(j.error?' — '+errorText(j.error):'')).join('\n'));
    }
    const cancel=/^\/cancel(?: (all|\d{1,16}))?$/.exec(command);
    if (!cancel) return this.reply(owner,'Неизвестная команда. Введите /help.');
    let affected;
    if (!cancel[1] && this.insertMode(owner)) {
      this.sql('DELETE FROM insert_mode WHERE owner=?',owner);
      return this.reply(owner,'Режим замены рекламы отменён. Следующее видео будет обычным роликом.',true);
    }
    if(cancel[1]==='all')this.sql('DELETE FROM insert_mode WHERE owner=?',owner);
    if (cancel[1]==='all') affected=this.sql("UPDATE clips SET status='cancelled',file=NULL WHERE owner=? AND status IN ('queued','processing')",owner);
    else if (cancel[1]) affected=this.sql("UPDATE clips SET status='cancelled',file=NULL WHERE owner=? AND id=? AND status IN ('queued','processing')",owner,cancel[1]);
    else {
      const last=[...this.sql("SELECT id,groupKey FROM clips WHERE owner=? AND status IN ('queued','processing') ORDER BY createdAt DESC,id DESC LIMIT 1",owner)][0];
      affected=last ? last.groupKey
        ? this.sql("UPDATE clips SET status='cancelled',file=NULL WHERE owner=? AND groupKey=? AND status IN ('queued','processing')",owner,last.groupKey)
        : this.sql("UPDATE clips SET status='cancelled',file=NULL WHERE owner=? AND id=? AND status IN ('queued','processing')",owner,last.id) : {rowsWritten:0};
    }
    this.sql("DELETE FROM video_buffer_jobs WHERE jobId IN (SELECT id FROM clips WHERE owner=? AND status='cancelled')",owner);
    this.cleanupDirect();
    return this.reply(owner,affected.rowsWritten?'Отменено: '+affected.rowsWritten+'. Уже готовые ролики остались в «Рекламе».':'Нет незавершённых роликов для отмены.');
  }

  label(j) {
    return ({queued:'в очереди',processing:'в работе · '+j.progress+'%',ready:'готово · 100%',failed:'ошибка',cancelled:'отменено'})[j.status]||j.status;
  }

  summary(j) {
    if (!j.groupKey || !j.groupKey.startsWith('g:')) return '';
    const counts=[...this.sql(`SELECT COUNT(*) AS n,
      SUM(CASE WHEN status='ready' THEN 1 ELSE 0 END) AS ready,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status IN ('cancelled','deleted') THEN 1 ELSE 0 END) AS cancelled,
      SUM(CASE WHEN status IN ('ready','failed','cancelled','deleted') THEN 100 ELSE progress END) AS progress
      FROM clips WHERE owner=? AND groupKey=?`,j.owner,j.groupKey)][0];
    return '\nПачка (получено '+counts.n+'): '+Math.floor(counts.progress/counts.n)+'% обработано · готово '+counts.ready+' · ошибок '+counts.failed+' · отменено '+counts.cancelled+'.';
  }

  async updateJob(j,status,code=null) {
    const progress=status==='ready'?100:j.progress||0;
    const result=this.sql("UPDATE clips SET status=?,progress=?,error=?,file=NULL WHERE id=? AND status IN ('queued','processing')",status,progress,code,j.id);
    if (!result.rowsWritten) return;
    if(status==='ready'&&!j.isInsert)await this.buffer.wake(j.id);
    else this.buffer.forget(j.id);
    this.cleanupDirect();
    let message='#'+j.id+' '+j.name+': '+this.label({...j,status,progress});
    if (code) message+=' — '+errorText(code);
    if (status==='ready') message+=j.isInsert?' — вставка установлена.':' — в разделе «Реклама».';
    await this.notify(j.owner,message+this.summary(j),this.statusKey(j));
    // Keep an explicit per-file failure reason in a batch even after the batch card advances.
    if(status==='failed'&&j.groupKey?.startsWith('g:'))await this.notify(j.owner,message);
  }

  directAvailable() {return !!this.sqlitePreviews&&pullMode(this.env)&&telegramPollMode(this.env)&&this.ownerIds().length===1;}
  directId(file) {return /^upload:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(file||'')?.[1]||null;}
  releaseDirect(uploadId) {
    this.sql('DELETE FROM direct_chunks WHERE uploadId=?',uploadId);
    this.sql("UPDATE direct_uploads SET state='released',touchedAt=? WHERE uploadId=?",Date.now(),uploadId);
  }
  cleanupDirect() {
    const now=Date.now();
    const expired=[...this.sql("SELECT uploadId FROM direct_uploads WHERE state='open' AND touchedAt<?",now-UPLOAD_TTL)];
    for(const row of expired)this.releaseDirect(row.uploadId);
    const terminal=[...this.sql(`SELECT u.uploadId FROM direct_uploads u JOIN clips c ON c.id=u.jobId
      WHERE u.state='queued' AND c.status IN ('ready','failed','cancelled','deleted')
      AND NOT EXISTS(SELECT 1 FROM inserts i WHERE i.file='upload:'||u.uploadId)`)];
    for(const row of terminal)this.releaseDirect(row.uploadId);
    this.sql("DELETE FROM direct_uploads WHERE state='released' AND touchedAt<?",now-UPLOAD_TTL);
  }
  directQuota() {
    const [row]=this.sql("SELECT COALESCE(SUM(size),0) AS reserved FROM direct_uploads WHERE state IN ('open','queued')");
    return {available:Math.max(0,DIRECT_QUOTA-Number(row?.reserved||0)),capacity:DIRECT_QUOTA,chunkSize:DIRECT_CHUNK};
  }
  newDirectJobId() {
    for(let i=0;i<100;i++){
      const id=Date.now()*1000+crypto.getRandomValues(new Uint32Array(1))[0]%1000;
      if(![...this.sql('SELECT 1 FROM clips WHERE id=? UNION SELECT 1 FROM direct_uploads WHERE jobId=?',id,id)].length)return id;
    }
    throw new Error('Queue identifier unavailable');
  }
  async directUpload(req,path) {
    const failure=(status,error)=>Response.json({error},{status,headers:{'Cache-Control':'no-store'}});
    if(!this.directAvailable())return failure(503,'Сначала подключите единственного владельца Telegram.');
    const owner=this.ownerIds()[0],now=Date.now();
    if(path==='/quota'&&req.method==='GET'){this.cleanupDirect();return Response.json(this.directQuota());}
    if(req.method!=='POST')return failure(405,'Неверный метод.');
    if(path==='/start'){
      this.cleanupDirect();
      const input=await req.json(),size=input?.size,kind=input?.kind,name=String(input?.name||'').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,100);
      if(!Number.isSafeInteger(size)||size<=0||!['source','insert','ready'].includes(kind)||!/\.(mp4|mov)$/i.test(name))
        return failure(400,'Выберите MP4/MOV и тип загрузки.');
      if(kind==='ready'&&(!/\.mp4$/i.test(name)||size>30_000_000))return failure(400,'Готовое видео должно быть в MP4 до 30 МБ.');
      const quota=this.directQuota();
      if(size>quota.available)return failure(413,'Недостаточно места в бесплатном внутреннем хранилище. Свободно '+quota.available+' байт.');
      const uploadId=crypto.randomUUID(),jobId=this.newDirectJobId();
      this.sql("INSERT INTO direct_uploads VALUES(?,?,?,0,?,?,'open',?,?)",uploadId,owner,size,kind,name,now,jobId);
      return Response.json({uploadId,chunkSize:DIRECT_CHUNK,received:0});
    }
    const match=/^\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(finish|abort|chunk\/(\d{1,5}))$/.exec(path);
    if(!match)return failure(404,'Загрузка не найдена.');
    const [,uploadId,action,index]=match;
    const upload=[...this.sql('SELECT * FROM direct_uploads WHERE uploadId=? AND owner=?',uploadId,owner)][0];
    if(!upload)return failure(404,'Загрузка не найдена.');
    if(action==='abort'){
      if(upload.state==='open'){this.releaseDirect(uploadId);return Response.json({aborted:true});}
      return failure(409,'Файл уже передан в очередь. Удалите ролик в кабинете.');
    }
    if(action==='finish'){
      if(upload.state!=='open'){
        const [job]=this.sql('SELECT id FROM clips WHERE id=? AND owner=?',upload.jobId,owner);
        return job?Response.json({jobId:job.id,accepted:true}):failure(409,'Загрузка закрыта.');
      }
      if(upload.received!==upload.size)return failure(409,'Файл загружен не полностью.');
      if(upload.kind==='ready'){
        const first=[...this.sql('SELECT bytes FROM direct_chunks WHERE uploadId=? AND idx=0',uploadId)][0];
        const header=first?new Uint8Array(first.bytes):new Uint8Array();
        if(header.length<12||String.fromCharCode(...header.subarray(4,8))!=='ftyp')return failure(400,'Файл не является MP4.');
        const total=[...this.sql('SELECT COALESCE(SUM(size),0) AS size FROM preview_objects')][0].size;
        if(total+upload.size>100_000_000)return failure(413,'Место для готовых видео заполнено. Удалите ненужные ролики.');
        const key=this.key(upload.jobId);
        const save=()=>{
          this.sql('INSERT INTO preview_objects VALUES(?,?,0)',key,upload.size);
          this.sql('INSERT INTO preview_chunks SELECT ?,idx*2,substr(bytes,1,262144) FROM direct_chunks WHERE uploadId=?',key,uploadId);
          this.sql('INSERT INTO preview_chunks SELECT ?,idx*2+1,substr(bytes,262145) FROM direct_chunks WHERE uploadId=? AND length(bytes)>262144',key,uploadId);
          this.sql('UPDATE preview_objects SET ready=1 WHERE key=?',key);
          this.sql(`INSERT INTO clips (id,owner,message,name,createdAt,file,isInsert,status,groupKey,progress,error)
            VALUES(?,?,?,?,?,NULL,0,'ready',?,100,NULL)`,upload.jobId,owner,upload.jobId,upload.name,new Date().toISOString(),'s:'+upload.jobId);
          this.releaseDirect(uploadId);
        };
        if(this.ctx.storage.transactionSync)this.ctx.storage.transactionSync(save);
        else {try {save();}catch(e){this.sql('DELETE FROM preview_chunks WHERE key=?',key);this.sql('DELETE FROM preview_objects WHERE key=?',key);this.sql('DELETE FROM clips WHERE id=?',upload.jobId);throw e;}}
        return Response.json({jobId:upload.jobId,accepted:true});
      }
      const insert=upload.kind==='insert';
      this.sql(`INSERT OR IGNORE INTO clips (id,owner,message,name,createdAt,file,isInsert,status,groupKey,progress,error)
        VALUES(?,?,?,?,?,?,?,'queued',?,0,NULL)`,upload.jobId,owner,upload.jobId,insert?'Вставка · '+upload.name:upload.name,
        new Date().toISOString(),'upload:'+uploadId,Number(insert),'s:'+upload.jobId);
      this.sql("UPDATE direct_uploads SET state='queued',touchedAt=? WHERE uploadId=?",now,uploadId);
      await this.notify(owner,(insert?'Рекламная вставка':'Видео')+' принято из кабинета · 0%.',this.statusKey({id:upload.jobId,groupKey:'s:'+upload.jobId}));
      return Response.json({jobId:upload.jobId,accepted:true});
    }
    if(upload.state!=='open')return failure(409,'Загрузка закрыта.');
    const idx=Number(index),offset=idx*DIRECT_CHUNK,expected=Math.min(DIRECT_CHUNK,upload.size-offset);
    if(expected<=0)return failure(409,'Фрагмент вне файла.');
    const bytes=await req.arrayBuffer();
    if(bytes.byteLength!==expected)return failure(422,'Размер фрагмента не совпадает.');
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
    // Re-read after hashing; another request may have aborted or supplied this index.
    const current=[...this.sql('SELECT state,received FROM direct_uploads WHERE uploadId=? AND owner=?',uploadId,owner)][0];
    if(current?.state!=='open')return failure(409,'Загрузка закрыта.');
    const prior=[...this.sql('SELECT digest FROM direct_chunks WHERE uploadId=? AND idx=?',uploadId,idx)][0];
    if(prior)return prior.digest===hash?Response.json({received:current.received}):failure(409,'Фрагмент уже записан с другим содержимым.');
    if(offset!==current.received)return failure(409,'Отправьте предыдущий фрагмент.');
    this.sql('INSERT INTO direct_chunks VALUES(?,?,?,?)',uploadId,idx,hash,bytes);
    this.sql('UPDATE direct_uploads SET received=received+?,touchedAt=? WHERE uploadId=?',bytes.byteLength,now,uploadId);
    return Response.json({received:current.received+bytes.byteLength});
  }
  replaceInsert(job) {
    const direct=this.directId(job.file);
    this.sql(`INSERT INTO inserts VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET message=excluded.message,file=excluded.file
      WHERE excluded.message=0 OR excluded.message>inserts.message`,job.owner,direct?0:job.message,job.file);
  }
  directMeta(owner,file){
    const id=this.directId(file);if(!id)return null;
    return [...this.sql("SELECT uploadId,size FROM direct_uploads WHERE uploadId=? AND owner=? AND state='queued' AND received=size",id,owner)][0]||null;
  }
  directStream(meta,job,nonce) {
    let index=0,read=0;const sql=this.sql,queue=this;
    const body=new ReadableStream({pull(controller){
      if(read===meta.size){controller.close();return;}
      if(!queue.leased(job.id,nonce)){controller.error(new Error('Lease closed'));return;}
      const row=[...sql('SELECT bytes FROM direct_chunks WHERE uploadId=? AND idx=?',meta.uploadId,index++)][0];
      if(!row){controller.error(new Error('Input unavailable'));return;}
      const bytes=new Uint8Array(row.bytes);read+=bytes.byteLength;
      if(read>meta.size){controller.error(new Error('Input size mismatch'));return;}
      controller.enqueue(bytes);
    }});
    return new Response(body,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(meta.size),'Cache-Control':'no-store'}});
  }

  async deleteJob(id) {
    const fail=(status,error)=>Response.json({error},{status});
    const job=[...this.sql('SELECT * FROM clips WHERE id=?',id)][0];
    if(!job||!this.ownerIds().includes(job.owner)||(job.isInsert&&job.status==='ready'))return fail(404,'Ролик не найден.');
    if(job.status==='deleted')return Response.json({deleted:true});
    if(job.status==='processing'&&!pullMode(this.env))return fail(409,'Дождитесь завершения обработки.');
    if(job.status==='ready'){
      this.buffer.forget(id);
      const key=[...this.sql('SELECT previewKey FROM leases WHERE id=?',id)][0]?.previewKey||this.key(id);
      await this.previewBucket.delete(key);
    }
    // Keep a tombstone: a repeated Telegram update must not recreate a removed job.
    this.sql("UPDATE clips SET status='deleted',file=NULL WHERE id=? AND owner=?",id,job.owner);
    this.sql('DELETE FROM leases WHERE id=?',id);
    this.sql('DELETE FROM render_stages WHERE id=?',id);
    this.buffer.forget(id);
    this.cleanupDirect();
    return Response.json({deleted:true,...(this.directAvailable()?{quota:this.directQuota()}:{})});
  }

  previewQuota() {
    if(!this.sqlitePreviews)return null;
    const capacity=100000000;
    const used=Number([...this.sql('SELECT COALESCE(SUM(size),0) AS size FROM preview_objects')][0].size);
    return {capacity,maxFileSize:30000000,available:Math.max(0,capacity-used)};
  }

  async monitorVideo() {
    const cfg=this.buffer.config();
    if(!this.buffer.active(cfg))return;
    const now=Date.now();
    const seen=Number([...this.sql('SELECT lastSeen FROM renderer_state WHERE id=1')][0]?.lastSeen||0);
    const previous=[...this.sql('SELECT version,flags FROM video_health WHERE id=1')][0];
    const old=previous?.version===String(cfg.version)?previous.flags:0;
    const next=videoWarnings(now-Math.max(seen,cfg.sinceMs),this.directAvailable()?this.directQuota():null,this.previewQuota(),old);
    if(next.flags===old)return;
    // Record the edge before network I/O. An ambiguous timeout must not spam the owner.
    this.sql('INSERT OR REPLACE INTO video_health(id,version,flags) VALUES(1,?,?)',String(cfg.version),next.flags);
    if(!next.lines.length)return;
    // The local poller may be offline. Only message the sole active owner, never a guest.
    try {
      await this.telegram('sendMessage',{chat_id:cfg.owner,text:next.lines.join('\n')});
    } catch {console.warn('Video health notification was not confirmed');}
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if(path==='/health'&&req.method==='POST'){
      await this.monitorVideo();
      return new Response(null,{status:204});
    }
    const remove=/^\/jobs\/(\d{1,16})\/delete$/.exec(path);
    if(remove)return req.method==='POST'?this.deleteJob(remove[1]):new Response(null,{status:405});
    if(path.startsWith('/buffer/'))return this.buffer.route(req,path);
    if(path.startsWith('/upload/'))return this.directUpload(req,path.slice(7));
    if (path.startsWith('/renderer/')) return pullMode(this.env) ? this.renderer(req,path.slice(9)) : new Response(null,{status:404});
    if (path.startsWith('/poll/')) return this.poll(req,path.slice(5));
    if (req.method === 'GET') {
      if (path.startsWith('/preview/')) return this.preview(path.slice(9),req.headers.get('Range'));
      const ids=this.ownerIds();
      if (!ids.length) return Response.json({connected:false,canPair:true,insertConfigured:false,jobs:[],...(telegramPollMode(this.env)?{pollerReady:this.pollReady(),transport:this.bridgeMode()}:{})});
      const slots=ids.map(()=>'?').join(',');
      const rows = this.sql(`SELECT c.id,c.name,c.createdAt,c.status,c.progress,c.error,c.isInsert,
          s.stage,s.updatedAt AS stageUpdatedAt FROM clips c LEFT JOIN render_stages s ON s.id=c.id
          WHERE c.owner IN (${slots}) AND c.status!='deleted' AND NOT (c.isInsert AND c.status='ready')
          ORDER BY c.createdAt DESC,c.id DESC LIMIT 50`,...ids);
      const jobs = [...rows].map(({id,error,isInsert,stage,stageUpdatedAt,...job}) => job.status==='ready'
        ? {...job,id:String(id),previewUrl:'/api/marketing/preview/'+id} : {...job,id:String(id),...(stage?{stage,stageUpdatedAt}:{}),...(isInsert?{isInsert:true}:{}),...(error?{error:errorText(error)}:{})});
      const insert=[...this.sql(`SELECT COALESCE(u.name,c.name,'Рекламная вставка') AS name,u.size AS size FROM inserts i LEFT JOIN direct_uploads u ON i.file='upload:'||u.uploadId AND u.owner=i.owner LEFT JOIN clips c ON c.owner=i.owner AND c.message=i.message AND c.isInsert=1 WHERE i.owner IN (${slots}) LIMIT 1`,...ids)][0];
      const insertConfigured=!!insert;
      const directUpload=this.directAvailable();if(directUpload)this.cleanupDirect();
      const previewQuota=this.previewQuota();
      return Response.json({connected:true,canPair:false,automation:this.buffer.info(),previewQuota,rendererOnline:Date.now()-Number([...this.sql('SELECT lastSeen FROM renderer_state WHERE id=1')][0]?.lastSeen||0)<60000,insertConfigured,insert:insert||null,jobs,directUpload,...(directUpload?{quota:this.directQuota()}:{}),...(telegramPollMode(this.env)?{pollerReady:this.pollReady(),transport:this.bridgeMode()}:{})});
    }
    if (req.method!=='POST') return new Response(null,{status:405});
    if (path==='/pair') return this.pair();
    if (path==='/command') return this.command(await req.json());
    if (path!=='/enqueue') return new Response(null,{status:404});
    const {id,owner,message,name,file,insert:captionInsert,group,error,sentAt,sourceKey} = await req.json();
    if (!this.ownerIds().includes(owner) || [...this.sql('SELECT 1 FROM commands WHERE id=?',id)].length) return ignored();
    const armed=this.insertMode(owner), insert=captionInsert||armed;
    if (armed && group && !captionInsert) {
      // An album is never silently split between advertisement and ordinary clips.
      if(!this.sql('INSERT OR IGNORE INTO commands VALUES(?)',id).rowsWritten)return ignored();
      return this.reply(owner,'Для рекламной вставки нужен один файл, не альбом. Пришлите одно видео или нажмите «Отмена».',true);
    }
    const groupKey=insert?'s:'+id:group?'g:'+group:'s:'+id;
    const result = this.sql(`INSERT OR IGNORE INTO clips (id,owner,message,name,createdAt,file,isInsert,status,groupKey,progress,error) VALUES(?,?,?,?,?,?,?,?,?,0,?)`,
      id,owner,message,insert ? 'Вставка · ' + name : name,new Date().toISOString(),file,Number(insert),error?'failed':'queued',groupKey,error);
    const auto=!!result.rowsWritten&&!error&&!insert&&this.buffer.register(id,owner,sentAt,sourceKey);
    // Wake a pending job even if the previous webhook stopped just before setAlarm.
    if (!pullMode(this.env) && this.pending()) await this.ctx.storage.setAlarm(Date.now());
    if (!result.rowsWritten) return ignored();
    if (armed && insert && !error) this.sql('DELETE FROM insert_mode WHERE owner=?',owner);
    const j={id,owner,name,groupKey};
    return this.reply(owner,(error?'#'+id+' '+name+': ошибка — '+errorText(error)+(armed?' Режим замены включён: пришлите один файл повторно.':'')
      : insert?'Вставка принята · 0%. После успешной проверки она заменит рекламу. Следующее видео — обычный ролик.':group?'#'+id+' '+name+': принято в пачку.'
      :'#'+id+' '+name+': видео принято · 0%. Статус и результат — в разделе «Реклама».')+
      (auto?.duplicate?' Этот файл уже получен в задании #'+auto.duplicate+'. Смонтирую снова без повторной автоотправки.':
        auto?.accepted?' После монтажа ролик уйдёт в Buffer на три канала. До готовности отменить — /cancel '+id+'.':'')+this.summary(j));
  }

  pending() {
    return [...this.sql(`SELECT * FROM clips WHERE status IN ('queued','processing')
      ORDER BY createdAt,id LIMIT 1`)][0];
  }

  get previewBucket() { return this.sqlitePreviews || this.env.VIDEO_PREVIEWS; }

  key(id) {
    return 'preview/'+this.ctx.id.toString()+'/'+id+'.mp4';
  }

  async preview(id,range) {
    const [job] = this.sql("SELECT owner FROM clips WHERE id=? AND status='ready' AND isInsert=0",id);
    const missing = () => new Response(null,{status:404});
    if (!job || !this.ownerIds().includes(job.owner)) return missing();
    const bucket = this.previewBucket, key = [...this.sql('SELECT previewKey FROM leases WHERE id=?',id)][0]?.previewKey || this.key(id);
    const headers = {'Accept-Ranges':'bytes','Content-Type':'video/mp4'};
    let options;
    if (range) {
      const meta = await bucket.head(key);
      if (!meta) return missing();
      const size = meta.size, match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const [,first,last] = match || [];
      const offset = first ? Number(first) : Math.max(0,size-Number(last));
      const end = first && last ? Math.min(Number(last),size-1) : size-1;
      if (!match || !(offset <= end)) return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});
      options = {range:{offset,length:end-offset+1}};
      headers['Content-Range'] = `bytes ${offset}-${end}/${size}`;
    }
    const video = await bucket.get(key,options);
    if (!video) return missing();
    headers['Content-Length'] = String(options?.range.length ?? video.size);
    return new Response(video.body,{status:range ? 206 : 200,headers});
  }

  async alarm() {
    if (pullMode(this.env)) return this.buffer.alarm();
    const job = this.pending();
    if (!job) return;
    this.sql("UPDATE clips SET status='processing',progress=MAX(progress,10) WHERE id=?",job.id);
    let status = 'failed', reason='render';
    try {
      if (!this.ownerIds().includes(job.owner)) {reason='owner';return;}
      if (job.isInsert) {
        await this.render(job.file);
        this.replaceInsert(job);
      } else {
        const [ad] = this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message);
        if (!ad) {reason='missing_insert';return;}
        // A retry after a crash writes the same private key. No outbound delivery.
        const video = await this.render(job.file,ad.file);
        await this.previewBucket.put(this.key(job.id),video,{httpMetadata:{contentType:'video/mp4'}});
      }
      status = 'ready';
    } catch {
      // Never log Telegram URLs, media, or credentials.
    } finally {
      await this.updateJob(job,status,status==='failed'?reason:null);
      if (!pullMode(this.env) && this.pending()) await this.ctx.storage.setAlarm(Date.now());
    }
  }

  recordStage(id,stage) {
    this.sql('INSERT OR REPLACE INTO render_stages VALUES(?,?,?)',id,stage,Date.now());
  }

  async diagnostics() {
    const ids=this.ownerIds();
    if(!ids.length)return Response.json({counts:{},active:[],readyVideos:[]});
    const marks=ids.map(()=>'?').join(',');
    const counts=Object.fromEntries([...this.sql('SELECT status,COUNT(*) AS n FROM clips WHERE owner IN ('+marks+') GROUP BY status',...ids)].map(row=>[row.status,row.n]));
    const active=[...this.sql(`SELECT c.id,c.isInsert,c.progress,l.attempts,l.expires,s.stage,s.updatedAt
      FROM clips c LEFT JOIN leases l ON l.id=c.id LEFT JOIN render_stages s ON s.id=c.id
      WHERE c.owner IN (${marks}) AND c.status='processing' ORDER BY c.createdAt LIMIT 10`,...ids)];
    const readyVideos=[];
    const done=[...this.sql(`SELECT c.id,l.previewKey FROM clips c LEFT JOIN leases l ON l.id=c.id
      WHERE c.owner IN (${marks}) AND c.status='ready' AND c.isInsert=0 ORDER BY c.createdAt DESC LIMIT 5`,...ids)];
    for(const job of done){
      const meta=await this.previewBucket.head(job.previewKey||this.key(job.id));
      readyVideos.push({id:job.id,bytes:meta?.size||0,stored:!!meta?.size});
    }
    return Response.json({counts,active,readyVideos,checkedAt:Date.now()},{headers:{'Cache-Control':'no-store'}});
  }

  async claim(heartbeat=false) {
    const now = Date.now();
    const last=[...this.sql('SELECT lastSeen FROM renderer_state WHERE id=1')][0]?.lastSeen||0;
    if(now-last>20000)this.sql('INSERT INTO renderer_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET lastSeen=excluded.lastSeen',now);
    // Only one job at a time, including the advertising insert. Crash leases are retried.
    if ([...this.sql("SELECT 1 FROM leases l JOIN clips c ON c.id=l.id WHERE c.status='processing' AND l.expires>? LIMIT 1",now)].length)
      return new Response(null,{status:204});
    for (let i=0;i<50;i++) {
      const job = this.pending();
      if (!job) return new Response(null,{status:204});
      const old = [...this.sql('SELECT attempts,expires FROM leases WHERE id=?',job.id)][0];
      if(job.status==='queued'&&old?.expires>now)return new Response(null,{status:204});
      const ad = job.isInsert ? true : [...this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message)][0];
      if (!this.ownerIds().includes(job.owner) || (old?.attempts || 0)>=3 || !ad) {
        await this.updateJob(job,'failed',!this.ownerIds().includes(job.owner)?'owner':!ad?'missing_insert':'retries');
        continue;
      }
      const nonce=crypto.randomUUID(), expires=now+(heartbeat?120000:15*60*1000);
      this.sql(`INSERT INTO leases (id,nonce,expires,attempts) VALUES(?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,expires=excluded.expires,attempts=leases.attempts+1`,job.id,nonce,expires);
      this.sql("UPDATE clips SET status='processing',progress=10 WHERE id=?",job.id);
      this.recordStage(job.id,'claimed');
      await this.notify(job.owner,'#'+job.id+' '+job.name+': обработка началась · '+Math.max(job.progress,10)+'%.'+this.summary(job),this.statusKey(job));
      return Response.json({id:job.id,lease:nonce,insert:!!job.isInsert});
    }
    return new Response(null,{status:204});
  }

  leased(id, nonce) {
    if (!/^[\w-]{36}$/.test(nonce || '')) return null;
    const job=[...this.sql(`SELECT c.* FROM clips c JOIN leases l ON c.id=l.id
      WHERE c.id=? AND c.status='processing' AND l.nonce=? AND l.expires>?`,id,nonce,Date.now())][0];
    return job && this.ownerIds().includes(job.owner) ? job : null;
  }

  async renderer(req,path) {
    const empty = status => new Response(null,{status});
    if (path==='/claim' && req.method==='POST') return this.claim(req.headers.get('X-Render-Heartbeat')==='v1');
    if(path==='/diagnostics'&&req.method==='GET')return this.diagnostics();
    const match=/^\/(\d{1,16})\/(source|ad|source-id|ad-id|source-data|ad-data|ready|failed|progress|retry|heartbeat)$/.exec(path);
    if (!match) return empty(404);
    const [,id,action]=match, nonce=req.headers.get('X-Render-Lease');
    const job=this.leased(id,nonce);
    if (!job) return empty(409);
    if (['source','ad','source-id','ad-id','source-data','ad-data'].includes(action)) {
      if (req.method!=='GET') return empty(405);
      const onlyId=action.endsWith('-id'),dataRoute=action.endsWith('-data');
      if((onlyId||dataRoute)!==telegramPollMode(this.env))return empty(404);
      const file=action.startsWith('source') ? job.file : !job.isInsert && [...this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message)][0]?.file;
      if (!file) return empty(404);
      const direct=this.directMeta(job.owner,file);
      if(dataRoute)return direct?this.directStream(direct,job,nonce):empty(404);
      if(onlyId){this.recordStage(id,action==='source-id'?'source_id_issued':'insert_id_issued');
        if(this.directId(file)&&!direct)return empty(404);
        const version=await digest(file);
        if(!this.leased(id,nonce))return empty(409);
        return Response.json(direct?{kind:'direct',size:direct.size}:{fileId:file},{headers:{'Cache-Control':'no-store','X-Render-Input-Version':version}});}
      let clip;
      try { clip=await this.download(file); }
      catch { return empty(502); }
      if (!this.leased(id,nonce)) return empty(409);
      return new Response(clip,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(clip.size)}});
    }
    if (req.method!=='POST') return empty(405);
    if(action==='heartbeat') {
      const now=Date.now();
      this.sql('UPDATE leases SET expires=? WHERE id=? AND nonce=?',now+120000,id,nonce);
      this.sql('INSERT INTO renderer_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET lastSeen=excluded.lastSeen',now);
      return empty(204);
    }
    if (action==='progress' || action==='failed' || action==='retry') {
      // Only fixed stage values/error codes. Never expose diagnostic payloads or credentials.
      if (Number(req.headers.get('Content-Length')||0)>512) return empty(413);
      let value={};try {const body=await req.text();if(body.length>512)return empty(413);if(body)value=JSON.parse(body);}catch{return empty(400);}
      if (!this.leased(id,nonce)) return empty(409);
      if(action==='retry'){
        const current=[...this.sql('SELECT attempts FROM leases WHERE id=? AND nonce=?',id,nonce)][0];
        if(!current)return empty(409);
        if(current.attempts>=3){this.recordStage(id,'retry_limit');await this.updateJob(job,'failed','retries');return empty(204);}
        this.sql("UPDATE clips SET status='queued',progress=0 WHERE id=? AND status='processing'",id);
        const delay=req.headers.get('X-Render-Heartbeat')==='v1'?[30000,120000,600000][current.attempts-1]:0;
        this.sql('UPDATE leases SET expires=? WHERE id=? AND nonce=?',delay?Date.now()+delay:0,id,nonce);
        this.recordStage(id,'retry_wait');
        await this.notify(job.owner,'Повтор обработки #'+id+': соединение прервалось, следующая попытка '+(current.attempts+1)+'/3.',this.statusKey(job));
        return empty(204);
      }
      if (action==='failed') {
        this.recordStage(id,'failed');
        await this.updateJob(job,'failed',Object.hasOwn(ERROR_TEXT,value?.code)?value.code:'render');
        return empty(204);
      }
      if (![25,50,80,95].includes(value?.percent)) return empty(422);
      if (value.percent>job.progress) {
        this.sql("UPDATE clips SET progress=? WHERE id=? AND status='processing'",value.percent,id);
        this.recordStage(id,({25:'inputs_downloaded',50:'validated',80:'encoded',95:'uploading'})[value.percent]);
        await this.notify(job.owner,'#'+id+' '+job.name+': '+value.percent+'% (этапы обработки).'+this.summary(job),this.statusKey(job));
      }
      return empty(204);
    }
    if (job.isInsert) {
      this.replaceInsert(job);
    } else {
      const size=Number(req.headers.get('Content-Length'));
      if (!Number.isSafeInteger(size) || size<=0 || size>30_000_000 || req.headers.get('Content-Type')!=='video/mp4') return empty(422);
      const blob=await req.blob();
      if (blob.size!==size) return empty(422);
      const key=this.key(id).replace(/\.mp4$/,'-'+nonce+'.mp4');
      try { await this.previewBucket.put(key,blob,{httpMetadata:{contentType:'video/mp4'}}); }
      catch { if(this.leased(id,nonce))await this.updateJob(job,'failed','storage');return empty(204); }
      if (!this.leased(id,nonce)) {
        await this.previewBucket.delete(key);
        return empty(409);
      }
      this.sql('UPDATE leases SET previewKey=? WHERE id=? AND nonce=?',key,id,nonce);
    }
    this.recordStage(id,'ready');
    await this.updateJob(job,'ready');
    return empty(204);
  }

  async download(id) {
    const info = await fetch(`https://api.telegram.org/bot${this.env.VIDEO_BOT_TOKEN}/getFile`,
      {method:'POST',body:new URLSearchParams({file_id:id}),redirect:'error',signal:AbortSignal.timeout(60000)});
    const {ok,result} = await info.json();
    if (!ok || !/^[\w-]+\/[\w-]+\.[\w]+$/.test(result.file_path) ||
        !Number.isSafeInteger(result.file_size) || result.file_size < 1 || result.file_size > 20 * 1024 * 1024)
      throw new Error('Invalid file');
    const response = await fetch(`https://api.telegram.org/file/bot${this.env.VIDEO_BOT_TOKEN}/${result.file_path}`,
      {redirect:'error',signal:AbortSignal.timeout(60000)});
    if (!response.ok || Number(response.headers.get('Content-Length')) !== result.file_size) throw new Error('Download failed');
    return response.blob();
  }

  async render(file, ad) {
    const container = this.ctx.container;
    if (!container.running) container.start({image:container.images.base,instance:'standard-3',enableInternet:false});
    await container.setInactivityTimeout(60000);
    const port = container.getTcpPort(8080);
    for (let i=0; i<60; i++) {
      const check = await port.fetch('http://container/health',{signal:AbortSignal.timeout(1000)}).catch(()=>null);
      if (check?.ok) break;
      if (i===59) throw new Error('Renderer unavailable');
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    const source = await this.download(file);
    const body = ad ? new Blob([source,await this.download(ad)]) : source;
    const response = await port.fetch('http://container/' + (ad ? 'render' : 'check'), {
      method:'POST',headers:{'X-First-Bytes':String(source.size)},body,signal:AbortSignal.timeout(300000),
    });
    if (!response.ok) throw new Error('Invalid clip');
    if (!ad) return;
    const size = Number(response.headers.get('Content-Length'));
    if (!(size > 0 && size <= 30_000_000) || response.headers.get('Content-Type') !== 'video/mp4')
      throw new Error('Invalid preview');
    return response.body;
  }
}

// Free-tier test-storage adapter: SQLite-backed Durable Object, bounded and private.
// 100 MB total; never deletes an existing preview automatically. No R2 subscription.
export class SQLitePreviewBucket {
  constructor(sql) {
    this.sql=sql;
    sql('CREATE TABLE IF NOT EXISTS preview_objects (key TEXT PRIMARY KEY, size INTEGER NOT NULL, ready INTEGER NOT NULL)');
    sql('CREATE TABLE IF NOT EXISTS preview_chunks (key TEXT, idx INTEGER, bytes BLOB NOT NULL, PRIMARY KEY(key,idx))');
  }
  async put(key,body) {
    const blob = body instanceof Blob ? body : await new Response(body).blob();
    const size = blob.size, total=[...this.sql('SELECT COALESCE(SUM(size),0) AS size FROM preview_objects')][0].size;
    if (size<=0 || size>30_000_000 || total+size>100_000_000) throw new Error('Preview storage limit');
    const chunk=262144;
    this.sql('INSERT INTO preview_objects VALUES(?,?,0)',key,size);
    try {
      for (let offset=0;offset<size;offset+=chunk) {
        const bytes=await blob.slice(offset,offset+chunk).arrayBuffer();
        this.sql('INSERT INTO preview_chunks VALUES(?,?,?)',key,offset/chunk,bytes);
      }
      this.sql('UPDATE preview_objects SET ready=1 WHERE key=?',key);
    } catch (e) {
      await this.delete(key); throw e;
    }
  }
  async head(key) { return [...this.sql('SELECT size FROM preview_objects WHERE key=? AND ready=1',key)][0] || null; }
  async get(key,{range}={}) {
    const meta=await this.head(key); if (!meta) return null;
    let offset=range?.offset ?? 0, end=range ? offset+range.length : meta.size;
    const sql=this.sql, chunk=262144;
    const body=new ReadableStream({pull(controller){
      if (offset>=end) {controller.close(); return;}
      const idx=Math.floor(offset/chunk), row=[...sql('SELECT bytes FROM preview_chunks WHERE key=? AND idx=?',key,idx)][0];
      if (!row) {controller.error(new Error('Preview unavailable'));return;}
      const bytes=new Uint8Array(row.bytes), start=offset%chunk, stop=Math.min(bytes.length,start+end-offset);
      if(stop<=start){controller.error(new Error('Invalid preview'));return;}
      controller.enqueue(bytes.subarray(start,stop)); offset+=stop-start;
    }});
    return {size:meta.size,body};
  }
  async delete(key) { this.sql('DELETE FROM preview_chunks WHERE key=?',key); this.sql('DELETE FROM preview_objects WHERE key=?',key); }
}

