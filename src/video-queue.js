import {owners, pullMode} from './marketing.js';

// One SQLite-backed Durable Object per bot. No sales bindings or shared cron.
export class VideoQueue {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = (query, ...values) => ctx.storage.sql.exec(query, ...values);
    this.sql(`CREATE TABLE IF NOT EXISTS clips (
      id INTEGER PRIMARY KEY, owner TEXT, message INTEGER, name TEXT, createdAt TEXT,
      file TEXT, isInsert INTEGER, status TEXT, UNIQUE(owner,message))`);
    this.sql('CREATE INDEX IF NOT EXISTS queue_status ON clips(status,createdAt)');
    this.sql('CREATE TABLE IF NOT EXISTS inserts (owner TEXT PRIMARY KEY, message INTEGER, file TEXT)');
    this.sql('CREATE TABLE IF NOT EXISTS leases (id INTEGER PRIMARY KEY, nonce TEXT, expires INTEGER, attempts INTEGER, previewKey TEXT)');
    if (pullMode(env) && env.VIDEO_PREVIEW_STORAGE === 'sqlite') this.sqlitePreviews=new SQLitePreviewBucket(this.sql);
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.startsWith('/renderer/')) return pullMode(this.env) ? this.renderer(req,path.slice(9)) : new Response(null,{status:404});
    if (req.method === 'GET') {
      if (path.startsWith('/preview/')) return this.preview(path.slice(9),req.headers.get('Range'));
      const ids = owners(this.env), slots = ids.map(() => '?').join(',');
      const rows = this.sql(`SELECT id,name,createdAt,status FROM clips WHERE owner IN (${slots})
        AND NOT (isInsert AND status='ready') ORDER BY createdAt DESC,id DESC LIMIT 50`, ...ids);
      const jobs = [...rows].map(({id,...job}) => job.status==='ready'
        ? {...job,previewUrl:'/api/marketing/preview/'+id} : job);
      const insertConfigured = [...this.sql(`SELECT 1 FROM inserts WHERE owner IN (${slots}) LIMIT 1`, ...ids)].length > 0;
      return Response.json({connected:insertConfigured || jobs.length > 0, insertConfigured, jobs});
    }
    const {id,owner,message,name,file,insert} = await req.json();
    const result = this.sql(`INSERT OR IGNORE INTO clips VALUES(?,?,?,?,?,?,?,'queued')`,
      id,owner,message,insert ? 'Вставка · ' + name : name,new Date().toISOString(),file,Number(insert));
    // Wake a pending job even if the previous webhook stopped just before setAlarm.
    if (!pullMode(this.env) && this.pending()) await this.ctx.storage.setAlarm(Date.now());
    if (!result.rowsWritten) return new Response(null,{status:204});
    return Response.json({method:'sendMessage',chat_id:owner,
      text:insert ? 'Вставка принята на проверку.' : 'Видео принято. Статус и результат — в разделе «Реклама».'});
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
    if (!job || !owners(this.env).includes(job.owner)) return missing();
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
    if (pullMode(this.env)) return;
    const job = this.pending();
    if (!job) return;
    this.sql("UPDATE clips SET status='processing' WHERE id=?",job.id);
    let status = 'failed';
    try {
      if (!owners(this.env).includes(job.owner)) return;
      if (job.isInsert) {
        await this.render(job.file);
        this.sql(`INSERT INTO inserts VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE
          SET message=excluded.message,file=excluded.file WHERE excluded.message>inserts.message`,
          job.owner,job.message,job.file);
      } else {
        const [ad] = this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message);
        if (!ad) return;
        // A retry after a crash writes the same private key. No outbound delivery.
        const video = await this.render(job.file,ad.file);
        await this.previewBucket.put(this.key(job.id),video,{httpMetadata:{contentType:'video/mp4'}});
      }
      status = 'ready';
    } catch {
      // Never log Telegram URLs, media, or credentials.
    } finally {
      this.sql("UPDATE clips SET status=?,file=NULL WHERE id=?",status,job.id);
      if (!pullMode(this.env) && this.pending()) await this.ctx.storage.setAlarm(Date.now());
    }
  }

  claim() {
    const now = Date.now();
    // Only one job at a time, including the advertising insert. Crash leases are retried.
    if ([...this.sql("SELECT 1 FROM leases l JOIN clips c ON c.id=l.id WHERE c.status='processing' AND l.expires>? LIMIT 1",now)].length)
      return new Response(null,{status:204});
    for (let i=0;i<50;i++) {
      const job = this.pending();
      if (!job) return new Response(null,{status:204});
      const old = [...this.sql('SELECT attempts FROM leases WHERE id=?',job.id)][0];
      const ad = job.isInsert ? true : [...this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message)][0];
      if (!owners(this.env).includes(job.owner) || (old?.attempts || 0)>=3 || !ad) {
        this.sql("UPDATE clips SET status='failed',file=NULL WHERE id=?",job.id);
        continue;
      }
      const nonce=crypto.randomUUID(), expires=now+15*60*1000;
      this.sql(`INSERT INTO leases (id,nonce,expires,attempts) VALUES(?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,expires=excluded.expires,attempts=leases.attempts+1`,job.id,nonce,expires);
      this.sql("UPDATE clips SET status='processing' WHERE id=?",job.id);
      return Response.json({id:job.id,lease:nonce,insert:!!job.isInsert});
    }
    return new Response(null,{status:204});
  }

  leased(id, nonce) {
    if (!/^[\w-]{36}$/.test(nonce || '')) return null;
    const job=[...this.sql(`SELECT c.* FROM clips c JOIN leases l ON c.id=l.id
      WHERE c.id=? AND c.status='processing' AND l.nonce=? AND l.expires>?`,id,nonce,Date.now())][0];
    return job && owners(this.env).includes(job.owner) ? job : null;
  }

  async renderer(req,path) {
    const empty = status => new Response(null,{status});
    if (path==='/claim' && req.method==='POST') return this.claim();
    const match=/^\/(\d{1,16})\/(source|ad|ready|failed)$/.exec(path);
    if (!match) return empty(404);
    const [,id,action]=match, nonce=req.headers.get('X-Render-Lease');
    const job=this.leased(id,nonce);
    if (!job) return empty(409);
    if (action==='source' || action==='ad') {
      if (req.method!=='GET') return empty(405);
      const file=action==='source' ? job.file : !job.isInsert && [...this.sql('SELECT file FROM inserts WHERE owner=? AND message<?',job.owner,job.message)][0]?.file;
      if (!file) return empty(404);
      const clip=await this.download(file);
      return new Response(clip,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(clip.size)}});
    }
    if (req.method!=='POST') return empty(405);
    if (action==='failed') {
      this.sql("UPDATE clips SET status='failed',file=NULL WHERE id=?",id);
      return empty(204);
    }
    if (job.isInsert) {
      this.sql(`INSERT INTO inserts VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE
        SET message=excluded.message,file=excluded.file WHERE excluded.message>inserts.message`,job.owner,job.message,job.file);
    } else {
      const size=Number(req.headers.get('Content-Length'));
      if (!Number.isSafeInteger(size) || size<=0 || size>30_000_000 || req.headers.get('Content-Type')!=='video/mp4') return empty(422);
      const blob=await req.blob();
      if (blob.size!==size) return empty(422);
      const key=this.key(id).replace(/\.mp4$/,'-'+nonce+'.mp4');
      await this.previewBucket.put(key,blob,{httpMetadata:{contentType:'video/mp4'}});
      if (!this.leased(id,nonce)) {
        await this.previewBucket.delete(key);
        return empty(409);
      }
      this.sql('UPDATE leases SET previewKey=? WHERE id=? AND nonce=?',key,id,nonce);
    }
    this.sql("UPDATE clips SET status='ready',file=NULL WHERE id=?",id);
    return empty(204);
  }

  async download(id) {
    const info = await fetch(`https://api.telegram.org/bot${this.env.VIDEO_BOT_TOKEN}/getFile`,
      {method:'POST',body:new URLSearchParams({file_id:id}),redirect:'error',signal:AbortSignal.timeout(60000)});
    const {ok,result} = await info.json();
    if (!ok || !/^[\w-]+\/[\w-]+\.[\w]+$/.test(result.file_path) ||
        !Number.isSafeInteger(result.file_size) || result.file_size < 1 || result.file_size > 20_000_000)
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
