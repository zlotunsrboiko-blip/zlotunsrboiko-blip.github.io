import {owners} from './marketing.js';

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
  }

  async fetch(req) {
    if (req.method === 'GET') {
      const path = new URL(req.url).pathname;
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
    if (this.pending()) await this.ctx.storage.setAlarm(Date.now());
    if (!result.rowsWritten) return new Response(null,{status:204});
    return Response.json({method:'sendMessage',chat_id:owner,
      text:insert ? 'Вставка принята на проверку.' : 'Видео принято. Статус и результат — в разделе «Реклама».'});
  }

  pending() {
    return [...this.sql(`SELECT * FROM clips WHERE status IN ('queued','processing')
      ORDER BY createdAt,id LIMIT 1`)][0];
  }

  key(id) {
    return 'preview/'+this.ctx.id.toString()+'/'+id+'.mp4';
  }

  async preview(id,range) {
    const [job] = this.sql("SELECT owner FROM clips WHERE id=? AND status='ready' AND isInsert=0",id);
    const missing = () => new Response(null,{status:404});
    if (!job || !owners(this.env).includes(job.owner)) return missing();
    const bucket = this.env.VIDEO_PREVIEWS, key = this.key(id);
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
        await this.env.VIDEO_PREVIEWS.put(this.key(job.id),video,{httpMetadata:{contentType:'video/mp4'}});
      }
      status = 'ready';
    } catch {
      // Never log Telegram URLs, media, or credentials.
    } finally {
      this.sql("UPDATE clips SET status=?,file=NULL WHERE id=?",status,job.id);
      if (this.pending()) await this.ctx.storage.setAlarm(Date.now());
    }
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
