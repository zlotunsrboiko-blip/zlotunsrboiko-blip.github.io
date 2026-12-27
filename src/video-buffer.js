import {BufferError,bufferChannels,bufferSubmit,channelEntry,refreshPost} from './buffer.js';

// The bot's own SQLite object, independent of sales and inventory.
const title='229212070909640704', text='Артикул Яндекс Маркета: '+title;
const targets=[
  {service:'instagram',name:'zlotun_ae'},
  {service:'tiktok',name:'z_l_o_t_u_n'},
  {service:'youtube',name:'Трезвый, но пьяный'}
];
const norm=name=>String(name||'').trim().replace(/^@/,'').normalize('NFC').toLowerCase();
function matches(channel,target){
  const names=target.service==='youtube'?[channel.name,channel.displayName]:[channel.name];
  return channel.service===target.service&&names.some(n=>norm(n)===norm(target.name));
}
function failure(c,message,retryable){
  return {...channelEntry(c,'now'),status:'error',state:'failed',error:message,retryable};
}
const verifyLater=r=>r?.postId&&!r.publishedUrl&&['accepted','scheduled','uncertain'].includes(r.state);
const verifyDelays=[15000,60000,180000];
const blocked=r=>r&&(r.postId||r.state!=='failed');
const safeError=e=>e instanceof BufferError?e.message:'Не удалось проверить доступность Buffer.';

export class VideoBuffer {
  constructor(queue,fetcher=fetch){
    this.q=queue;
    this.sql=queue.sql;
    this.env=queue.env;
    this.fetcher=fetcher;
    this.sql('CREATE TABLE IF NOT EXISTS video_buffer_settings (id INTEGER PRIMARY KEY, version TEXT NOT NULL, owner TEXT, sinceMs INTEGER, channels TEXT)');
    this.sql('CREATE TABLE IF NOT EXISTS video_buffer_sources (owner TEXT NOT NULL, sourceKey TEXT NOT NULL, jobId INTEGER NOT NULL, PRIMARY KEY(owner,sourceKey))');
    this.sql('CREATE TABLE IF NOT EXISTS video_buffer_jobs (jobId INTEGER PRIMARY KEY, version TEXT NOT NULL, attempts INTEGER NOT NULL, nextAt INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS video_buffer_results (jobId INTEGER NOT NULL, channelId TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(jobId,channelId))');
  }
  config(){
    const [row]=this.sql('SELECT * FROM video_buffer_settings WHERE id=1');
    return row;
  }
  active(cfg){
    const owners=this.q.ownerIds();
    return !!(cfg?.sinceMs&&owners.length===1&&owners[0]===cfg.owner&&this.env.VIDEO_RENDERER_MODE==='pull');
  }
  info(){
    const cfg=this.config(),enabled=!!cfg?.sinceMs;
    return {enabled,since:enabled?new Date(cfg.sinceMs).toISOString():null,
      channels:enabled?JSON.parse(cfg.channels).map(({organizationId,...channel})=>channel):targets,title,text,
      pausedReason:enabled&&!this.active(cfg)?'Изменился владелец или режим обработки. Отключите и настройте заново.':null};
  }
  async configure(input){
    if(input?.confirmed!==true||typeof input.enabled!=='boolean')throw new BufferError('Подтвердите изменение режима.');
    const old=this.config();
    if(input.enabled){
      if(old?.sinceMs)return this.info();
      const owners=this.q.ownerIds();
      if(owners.length!==1||this.env.VIDEO_RENDERER_MODE!=='pull')throw new BufferError('Нужны один владелец и локальный обработчик.',409);
      const {channels}=await bufferChannels(this.env,this.fetcher);
      const selected=targets.map(target=>{
        const found=channels.filter(c=>matches(c,target));
        if(found.length!==1||found[0].disconnected||found[0].locked||found[0].paused)
          throw new BufferError('Проверьте канал '+target.name+' в Buffer. Нужен один доступный канал без паузы.',409);
        return found[0];
      });
      if(this.config()?.version!==old?.version||this.q.ownerIds().join(',')!==owners[0])
        throw new BufferError('Настройки изменились. Обновите страницу.',409);
      this.sql('INSERT OR REPLACE INTO video_buffer_settings VALUES (1,?,?,?,?)',crypto.randomUUID(),owners[0],Date.now(),JSON.stringify(selected));
    }else{
      // Rotate even when off: an earlier in-flight enable must not undo this action.
      this.sql('INSERT OR REPLACE INTO video_buffer_settings VALUES (1,?,NULL,NULL,NULL)',crypto.randomUUID());
      this.sql('DELETE FROM video_buffer_jobs');
    }
    return this.info();
  }
  // Only for a newly inserted Telegram source from the authorized private chat.
  register(id,owner,sentAt,sourceKey){
    const cfg=this.config();
    if(!this.active(cfg)||cfg.owner!==owner||!Number.isSafeInteger(sentAt)||sentAt<=cfg.sinceMs||sentAt>Date.now()+30000)return false;
    if(sourceKey){
      const [old]=this.sql('SELECT jobId FROM video_buffer_sources WHERE owner=? AND sourceKey=?',owner,sourceKey);
      if(old){
        const busy=this.hasJob(old.jobId);
        const sent=[...this.sql('SELECT result FROM video_buffer_results WHERE jobId=?',old.jobId)].some(row=>blocked(JSON.parse(row.result)));
        if(busy||sent)return {duplicate:old.jobId};
      }
      this.sql('INSERT OR REPLACE INTO video_buffer_sources VALUES (?,?,?)',owner,sourceKey,id);
    }
    this.sql('INSERT OR IGNORE INTO video_buffer_jobs VALUES (?,?,0,0)',id,cfg.version);
    return {accepted:true};
  }
  hasJob(id){return !![...this.sql('SELECT 1 FROM video_buffer_jobs WHERE jobId=?',id)].length;}
  delivering(id){return !![...this.sql('SELECT 1 FROM video_buffer_jobs WHERE jobId=? AND attempts<3',id)].length;}
  forget(id){this.sql('DELETE FROM video_buffer_jobs WHERE jobId=?',id);}
  ready(id){
    const [row]=this.sql("SELECT owner FROM clips WHERE id=? AND status='ready' AND isInsert=0",id);
    return !!row&&this.q.ownerIds().includes(row.owner);
  }
  result(id,channel){
    const [row]=this.sql('SELECT result FROM video_buffer_results WHERE jobId=? AND channelId=?',id,channel);
    if(!row)return null;
    const r=JSON.parse(row.result);
    // A crash between createPost and receipt is ambiguous. Never retry this mutation.
    if(r.state==='sending'&&Date.now()-Date.parse(r.updatedAt)>120000)
      return {...r,state:'uncertain',status:'unknown',uncertain:true,error:'Нет ответа Buffer. Проверьте канал перед повтором.'};
    return r;
  }
  save(id,r){
    this.sql('INSERT OR REPLACE INTO video_buffer_results VALUES(?,?,?)',id,r.channelId,JSON.stringify(r));
  }
  async history(id,verifyOnly=null){
    if(!this.ready(id))throw new BufferError('Готовое видео не найдено.',404);
    const rows=[...this.sql('SELECT channelId FROM video_buffer_results WHERE jobId=? ORDER BY rowid',id)];
    const results=[];
    for(const {channelId} of rows){
      let r=this.result(id,channelId);
      if(verifyOnly?verifyOnly.has(channelId)&&verifyLater(r):r.postId&&!r.publishedUrl&&Date.now()-Date.parse(r.updatedAt)>=60000){
        try{
          const next=await refreshPost(r,this.env,this.fetcher);
          const current=this.result(id,channelId);
          if(current?.postId===r.postId&&current.updatedAt===r.updatedAt){this.save(id,next);r=next;}
          else r=current;
        }catch{r={...r,refreshError:'Показан сохранённый результат. Проверить Buffer сейчас не удалось.'};}
      }
      results.push(r);
    }
    return {results};
  }
  async deliver(input,cfg=null,channels=null){
    const id=String(input?.jobId);
    if(!/^\d{1,16}$/.test(id)||!this.ready(id))throw new BufferError('Готовое видео не найдено.',404);
    if(!cfg&&this.delivering(id))throw new BufferError('Для ролика выполняется автоотправка. Проверьте историю.',409);
    const valid=()=>this.ready(id)&&(!cfg||(this.config()?.version===cfg.version&&this.active(cfg)&&this.hasJob(id)));
    const previous=c=>{const r=this.result(id,c.id);return blocked(r)?r:null;};
    const control={
      automatic:!!cfg,channels,previous,valid,
      begin:async(c,entry)=>{
        if(!valid())throw new BufferError('Отправка остановлена.',409);
        const duplicate=previous(c);
        if(duplicate)return duplicate;
        this.save(id,entry);
        await this.q.ctx.storage.sync();
      },
      save:(c,r,started)=>{
        // An upload error in another concurrent request cannot overwrite a reservation.
        if(started||!previous(c))this.save(id,r);
      }
    };
    return bufferSubmit(input,this.env,this.fetcher,(_,job)=>this.q.preview(job),control);
  }
  async route(req,path){
    const history=/^\/buffer\/history\/(\d{1,16})$/.exec(path);
    try{
      if(req.method==='GET'&&history)return Response.json(await this.history(history[1]));
      if(req.method==='POST'&&path==='/buffer/automation')return Response.json({automation:await this.configure(await req.json())});
      if(req.method==='POST'&&path==='/buffer/submit')return Response.json(await this.deliver(await req.json()));
      return new Response(null,{status:404});
    }catch(error){
      return Response.json({error:safeError(error),uncertain:error instanceof BufferError?error.uncertain:true},
        {status:error instanceof BufferError?error.status:503});
    }
  }
  // A Durable Object has a single alarm. Serialize updates and preserve the earliest deadline.
  schedule(){
    const run=async()=>{
      const storage=this.q.ctx.storage;
      const current=await storage.getAlarm?.();
      const cfg=this.config(),next=this.active(cfg)&&this.next(cfg);
      if(!next)return;
      const time=Math.max(Date.now()+250,next.nextAt);
      if(current==null||current>time)await storage.setAlarm(time);
    };
    this.scheduler=(this.scheduler||Promise.resolve()).catch(()=>{}).then(run);
    return this.scheduler;
  }
  async wake(id){
    if(this.hasJob(id))await this.schedule();
  }
  next(cfg){
    return [...this.sql("SELECT j.* FROM video_buffer_jobs j JOIN clips c ON c.id=j.jobId WHERE j.version=? AND c.owner=? AND c.status='ready' AND c.isInsert=0 ORDER BY j.nextAt,c.createdAt LIMIT 1",cfg.version,cfg.owner)][0];
  }
  async alarm(){
    const cfg=this.config();
    if(!this.active(cfg))return;
    const job=this.next(cfg);
    if(!job)return;
    try{
      if(job.nextAt<=Date.now())await this.process(cfg,job);
    }finally{
      // Re-read after I/O: another clip may have arrived, been deleted or been disabled.
      await this.schedule();
    }
  }
  async process(cfg,job){
    const id=job.jobId;
    const valid=()=>this.config()?.version===cfg.version&&this.active(cfg)&&this.hasJob(id)&&this.ready(id);
    const selected=JSON.parse(cfg.channels);
    // Attempts 0..2 are delivery attempts. Later rounds are strictly read-only.
    if(job.attempts>=3){
      const ids=new Set(selected.map(c=>c.id));
      const {results}=await this.history(id,ids);
      if(!valid())return;
      const current=results.filter(r=>ids.has(r.channelId));
      const round=job.attempts-2;
      if(round<verifyDelays.length&&current.some(verifyLater)){
        this.sql('UPDATE video_buffer_jobs SET attempts=attempts+1,nextAt=? WHERE jobId=?',Date.now()+verifyDelays[round],id);
      }else{
        this.forget(id);
        await this.report(cfg.owner,id,current,true);
      }
      return;
    }
    const pending=selected.filter(c=>{const r=this.result(id,c.id);return !r||(!blocked(r)&&r.retryable);});
    try{
      if(pending.length&&valid()){
        const {channels}=await bufferChannels(this.env,this.fetcher);
        if(!valid())return;
        const live=[];
        for(const target of pending){
          const c=channels.find(c=>c.id===target.id&&c.organizationId===target.organizationId&&c.service===target.service);
          if(!c||!matches(c,targets.find(t=>t.service===target.service))||c.disconnected||c.locked||c.paused)
            this.save(id,failure(target,'Канал изменён или отключён. Проверьте его в Buffer.',false));
          else live.push(c);
        }
        if(live.length)await this.deliver({jobId:String(id),channelIds:live.map(c=>c.id),text,title,mode:'now',confirmed:true,promotional:true},cfg,live);
      }
    }catch(error){
      // A failure before createPost is safe to retry. An in-flight marker stays locked.
      if(valid())for(const c of pending)if(!blocked(this.result(id,c.id)))this.save(id,failure(c,safeError(error),true));
    }
    if(!valid())return;
    const results=selected.map(c=>this.result(id,c.id));
    if(job.attempts<2&&results.some(r=>r?.state==='failed'&&r.retryable&&!r.postId)){
      this.sql('UPDATE video_buffer_jobs SET attempts=attempts+1,nextAt=? WHERE jobId=?',Date.now()+(job.attempts?180000:60000),id);
    }else{
      const check=results.some(verifyLater);
      if(check)this.sql('UPDATE video_buffer_jobs SET attempts=3,nextAt=? WHERE jobId=?',Date.now()+verifyDelays[0],id);
      else this.forget(id);
      await this.report(cfg.owner,id,results,!check);
    }
  }
  async report(owner,id,results,final){
    const labels={accepted:'принято',scheduled:'в расписании',published:'опубликовано',draft:'черновик',
      reminder:'требуется ручная публикация',failed:'ошибка',uncertain:'нет подтверждения',sending:'проверьте в Buffer'};
    const lines=results.filter(Boolean).map(r=>{
      const state=final&&verifyLater(r)?'публикация не подтверждена, проверьте в Buffer':labels[r.state]||'проверьте статус';
      const detail=r.publishedUrl?' '+r.publishedUrl:r.error?' · '+r.error:'';
      return r.channel+' — '+state+detail;
    });
    await this.q.notify(owner,'Buffer #'+id+'\n'+lines.join('\n')+(final?'':'\nПроверю статус публикаций.'),'job:'+id);
  }
}
