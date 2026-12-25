'use strict';
window.marketingWorkspace=(()=>{
  const localRenderURL=new URL('local-render.html',document.currentScript.src).href;
  let panel,request,generation=0,refreshTimer,mediaUrl,previewGeneration=0,pairGeneration=0,uploadController,uploadId,selectedJob;const deleting=new Set();
  const h=(tag,cls,txt)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n;};
  const statuses={queued:'В очереди',processing:'Рендеринг',ready:'Готово',failed:'Ошибка',cancelled:'Отменено',uncertain:'Проверить отправку'};
  const view=()=>panel&&!panel.hidden&&document.body.classList.contains('marketing-mode');
  function layout(){
    panel.innerHTML=`
      <div class="mk-shell">
        <header class="mk-head"><div class="mk-heading"><span class="mk-kicker"><span class="mk-orbit"></span> DIGITAL GOODS / STUDIO</span><h1>Рекламный кабинет</h1><p>Видео, задачи и результаты — в одном пространстве.</p></div><div class="mk-chip"><i></i><span id="mk-connection">Проверяем подключение</span></div></header>
        <div class="mk-grid">
          <section class="mk-card mk-queue"><div class="mk-card-title"><div><h2>Очередь роликов</h2></div><button class="mk-btn" id="mk-refresh" type="button" aria-label="Обновить очередь">↻</button></div><p class="mk-muted" id="mk-renderer-state">Проверяем рендерер…</p><div id="mk-counts" class="mk-counts"><div><b>—</b><span>В очереди</span></div><div><b>—</b><span>В работе</span></div><div><b>—</b><span>Готово</span></div></div><div id="mk-jobs" class="mk-jobs" aria-live="polite"><p class="mk-muted">Загрузка задач…</p></div></section>
          <section class="mk-card mk-preview"><details id="mk-insert-details"><summary><span>Рекламная вставка</span><small id="mk-insert">Проверяем…</small></summary><p class="mk-muted">Чтобы заменить вставку, выберите «Рекламная вставка» при загрузке или отправьте /insert боту. Текущая вставка сохранится до успешной замены.</p><div id="mk-insert-jobs" class="mk-jobs"></div></details><p id="mk-quota" class="mk-muted"></p></section>
          <section class="mk-card mk-input"><h2>Ручная сборка</h2><p class="mk-muted">Выберите основной ролик. Рекламу можно сохранить на этом устройстве и использовать повторно. Сборка не ждёт облачной очереди.</p><a id="mk-local-render" class="mk-btn" target="_blank" rel="noopener">Собрать видео</a><h2>Telegram</h2><p class="mk-muted">Отправьте боту MP4 или MOV с разрешённым к использованию материалом. Длительность не ограничена заранее; облачный Telegram Bot API скачивает до 20 МБ на файл. Чтобы заменить рекламу, нажмите в боте «Заменить рекламу» или отправьте <code>/insert</code>, затем пришлите один файл. Подпись не нужна, можно поделиться из галереи.</p><div id="mk-bot-state" class="mk-pill">Ожидает подключения</div><div id="mk-pair" hidden><button type="button" class="mk-btn" id="mk-pair-btn">Подключить Telegram</button><p class="mk-muted" id="mk-pair-message"></p></div><p class="mk-muted">Команды: /status, /cancel, /cancel all.</p><div id="mk-upload" hidden><h3>Загрузка с устройства</h3><p class="mk-muted">Для крупных файлов, которые Telegram Bot API не скачивает.</p><select id="mk-upload-kind" aria-label="Тип файла"><option value="source">Обычное видео</option><option value="insert">Рекламная вставка</option><option value="ready">Готовое видео (MP4)</option></select><input id="mk-upload-file" type="file" accept="video/mp4,video/quicktime,.mp4,.mov" aria-label="Видеофайл"><div class="mk-upload-actions"><button class="mk-btn" id="mk-upload-send" type="button">Загрузить</button><button class="mk-btn" id="mk-upload-cancel" type="button" disabled>Отмена</button></div><p class="mk-muted" id="mk-upload-progress" role="status"></p></div></section>
          <section class="mk-card mk-output"><h2>Готовое видео</h2><p class="mk-muted">Выберите готовый ролик в очереди. Видео загружается только по запросу. Выберите ролик, чтобы создать черновик или запланировать публикацию в Buffer.</p><div id="mk-player" aria-live="polite"></div></section>
        </div><p id="mk-error" class="mk-error" role="status"></p>
      </div>`;
    panel.querySelector('#mk-local-render').href=localRenderURL;
    panel.querySelector('#mk-refresh').addEventListener('click',refresh);
    panel.querySelector('#mk-pair-btn').addEventListener('click',pair);
    panel.querySelector('#mk-upload-send').addEventListener('click',upload);
    panel.querySelector('#mk-upload-cancel').addEventListener('click',()=>uploadController?.abort());
  }
  function clearPreview(){selectedJob=null;previewGeneration++;if(mediaUrl){URL.revokeObjectURL(mediaUrl);mediaUrl=null;}panel?.querySelector('#mk-player')?.replaceChildren();}
  async function showPreview(job){
    clearPreview();selectedJob=job.id;const seq=previewGeneration,player=panel.querySelector('#mk-player');
    player.replaceChildren(h('p','mk-muted','Загрузка видео…'));
    try{const blob=await request(job.previewUrl,{blob:true});if(seq!==previewGeneration||!view())return;
      mediaUrl=URL.createObjectURL(blob);const video=h('video','mk-video');video.controls=true;video.playsInline=true;video.preload='metadata';video.src=mediaUrl;
      const title=h('p','mk-muted',job.name||'Видео');const close=h('button','mk-play','Закрыть');close.type='button';close.addEventListener('click',clearPreview);player.replaceChildren(title,video,close);attachBuffer(player,job,seq);
      player.scrollIntoView({block:'nearest'});
    }catch(e){if(seq===previewGeneration&&view())player.replaceChildren(h('p','mk-error',e.message));}
  }
  async function attachBuffer(player,job,seq){
    const box=h('section','mk-buffer');
    box.append(h('h3','','Публикация · Buffer'),h('p','mk-muted','Проверяем каналы…'));player.append(box);
    try{
      const data=await request('/api/marketing/buffer/channels');if(seq!==previewGeneration||!view())return;
      box.replaceChildren(h('h3','','Публикация · Buffer'));
      if(!data.configured){box.append(h('p','mk-muted','Buffer не настроен.'));return;}
      const channels=(data.channels||[]).filter(c=>!c.disconnected&&!c.locked);
      if(!channels.length){box.append(h('p','mk-muted','Нет доступных каналов. Проверьте подключения в Buffer.'));return;}
      const names={instagram:'Instagram',tiktok:'TikTok',youtube:'YouTube'};
      const form=h('form','mk-buffer-form'),checks=[];
      for(const c of channels){const label=h('label','mk-buffer-check'),input=h('input');input.type='checkbox';input.value=c.id;label.append(input,h('span','',names[c.service]+' · '+c.name+(c.paused?' (пауза)':'')));checks.push({input,c});form.append(label);}
      const title=h('input','mk-buffer-field');title.placeholder='Заголовок для YouTube';title.maxLength=100;title.setAttribute('aria-label','Заголовок для YouTube');
      const caption=h('textarea','mk-buffer-field');caption.rows=3;caption.maxLength=2000;caption.placeholder='Описание и хэштеги';caption.setAttribute('aria-label','Описание');
      const makeCheck=text=>{const label=h('label','mk-buffer-check'),input=h('input');input.type='checkbox';label.append(input,h('span','',text));return {label,input};};
      const ai=makeCheck('Содержит материалы, созданные ИИ'),promotional=makeCheck('Реклама своего бизнеса в TikTok');promotional.input.checked=true;
      const note=h('p','mk-muted','Черновик не публикуется. Очередь использует расписание каждого канала, указанное в Buffer.');
      const status=h('p','mk-muted');status.setAttribute('role','status');
      const draft=h('button','mk-btn','Сохранить черновик'),queue=h('button','mk-btn','Поставить в очередь');draft.type=queue.type='button';
      const actions=h('div','mk-upload-actions');actions.append(draft,queue);
      form.append(title,caption,ai.label,promotional.label,note,actions,status);box.append(form);
      form.addEventListener('submit',e=>e.preventDefault());
      const submit=async mode=>{
        const chosen=checks.filter(x=>x.input.checked);
        if(!chosen.length){status.textContent='Выберите каналы.';return;}
        if(chosen.some(x=>x.c.service==='youtube')&&!title.value.trim()){status.textContent='Укажите заголовок для YouTube.';return;}
        const channelsText=chosen.map(x=>names[x.c.service]+' · '+x.c.name).join(', ');
        if(!confirm((mode==='draft'?'Передать видео в Buffer как черновик? ':'Запланировать публикацию в ближайшее время по расписанию Buffer? ')+channelsText))return;
        draft.disabled=queue.disabled=true;status.textContent='Передаём готовое видео…';
        try{
          const result=await request('/api/marketing/buffer/submit',{method:'POST',body:JSON.stringify({jobId:String(job.previewUrl.split('/').pop()),channelIds:chosen.map(x=>x.c.id),text:caption.value,title:title.value,mode,confirmed:true,ai:ai.input.checked,promotional:promotional.input.checked})});
          const rows=result.results||[];status.replaceChildren();
          for(const row of rows){
            const line=h('div',row.ok?'mk-muted':'mk-error',(names[row.service]||row.service)+' · '+row.channel+': '+(row.ok?(mode==='draft'?'Черновик сохранён':row.dueAt?'Запланировано на '+new Date(row.dueAt).toLocaleString('ru-RU'):'Принято Buffer'):row.error));status.append(line);
            if(row.ok||row.uncertain){const item=checks.find(x=>x.c.id===row.channelId);if(item){item.input.checked=false;item.input.disabled=true;}}
          }
          if(!rows.length)status.textContent='Ответ пуст. Проверьте Buffer перед повтором.';
        }catch(e){status.textContent=e.message+' Проверьте Buffer перед повторной отправкой.';if(e.uncertain)for(const x of chosen){x.input.checked=false;x.input.disabled=true;}}
        finally{draft.disabled=queue.disabled=false;}
      };
      draft.addEventListener('click',()=>submit('draft'));queue.addEventListener('click',()=>submit('queue'));
    }catch(e){if(seq===previewGeneration&&view())box.replaceChildren(h('h3','','Публикация · Buffer'),h('p','mk-error',e.message));}
  }
  async function pair(){
    if(!view())return;
    const seq=++pairGeneration,button=panel.querySelector('#mk-pair-btn'),message=panel.querySelector('#mk-pair-message');
    button.disabled=true;message.textContent='Создаём одноразовый код…';
    try {
      const data=await request('/api/marketing/pair',{method:'POST',body:'{}'});
      if(seq!==pairGeneration||!view())return;
      if(!/^[a-f0-9]{32}$/.test(data.code||'')||data.botUrl!=='https://t.me/ZlotunVideoStudioBot')throw new Error('Сервер не вернул код привязки.');
      const link=h('a','','Открыть @ZlotunVideoStudioBot');link.href=data.botUrl;link.target='_blank';link.rel='noopener noreferrer';
      const code=h('code','', '/pair '+data.code);
      const copy=h('button','mk-play','Копировать команду');copy.type='button';copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(code.textContent);copy.textContent='Скопировано';}catch{copy.textContent='Выделите команду вручную';}});
      message.replaceChildren(h('span','','Код действует 10 минут. Отправьте команду своему боту: '),code,h('br'),copy,h('br'),link);
    }catch(e){if(seq===pairGeneration&&view())message.textContent=e.message;}finally{if(seq===pairGeneration)button.disabled=false;}
  }
  async function upload(){
    if(uploadController||!view())return;
    const node=panel.querySelector('#mk-upload-file'),file=node.files[0],kind=panel.querySelector('#mk-upload-kind').value;
    const progress=panel.querySelector('#mk-upload-progress'),send=panel.querySelector('#mk-upload-send'),cancel=panel.querySelector('#mk-upload-cancel');
    if(!file){progress.textContent='Выберите MP4 или MOV.';return;}
    uploadController=new AbortController();const signal=uploadController.signal;send.disabled=true;cancel.disabled=false;uploadId=null;
    const base='/api/marketing/upload';
    async function retry(path,options){
      for(let attempt=0;;attempt++){
        try{return await request(path,{...options,signal});}catch(e){if(signal.aborted||attempt>=2||(!e.uncertain&&e.status&&e.status<500))throw e;await new Promise(r=>setTimeout(r,500*(attempt+1)));}
      }
    }
    try{
      progress.textContent='Подготовка загрузки…';
      const start=await request(base+'/start',{method:'POST',body:JSON.stringify({name:file.name,size:file.size,kind}),signal});uploadId=start.uploadId;
      if(!/^[a-f0-9-]{36}$/.test(uploadId)||start.chunkSize!==512*1024)throw new Error('Сервер не подтвердил загрузку.');
      for(let i=0,offset=0;offset<file.size;i++,offset+=start.chunkSize){
        if(signal.aborted)throw new Error('Загрузка отменена');
        const blob=file.slice(offset,offset+start.chunkSize);
        const part=await retry(base+'/'+uploadId+'/chunk/'+i,{method:'POST',raw:true,body:blob});
        if(part.received!==offset+blob.size)throw new Error('Сервер не подтвердил фрагмент.');
        progress.textContent='Загрузка · '+Math.floor(100*part.received/file.size)+'%';
      }
      if(signal.aborted)throw new Error('Загрузка отменена');
      await retry(base+'/'+uploadId+'/finish',{method:'POST'});uploadId=null;node.value='';progress.textContent=kind==='ready'?'Готовое видео сохранено.':'Файл принят в очередь.';refresh();
      if(kind==='insert'){try{const {rememberAdvert}=await import(new URL('./local-render-store.js?v=13',localRenderURL).href);await rememberAdvert(file,'upload');progress.textContent='Вставка принята в очередь и сохранена для ручной сборки на этом устройстве.';}catch{progress.textContent='Вставка принята в очередь; локальная копия недоступна.';}}
    }catch(e){
      if(uploadId){try{await request(base+'/'+uploadId+'/abort',{method:'POST'});}catch{}}
      progress.textContent=signal.aborted?'Загрузка отменена; проверьте очередь, если она уже завершилась.':e.message;
    }finally{uploadId=null;uploadController=null;send.disabled=false;cancel.disabled=true;}
  }
  const mb=n=>(Number(n)/1e6).toLocaleString('ru-RU',{maximumFractionDigits:1})+' МБ';
  async function deleteJob(job,button){
    if(deleting.has(job.id)||!confirm('Удалить «'+job.name+'» из кабинета и освободить его место? Уже переданные в Buffer публикации не изменятся.'))return;
    deleting.add(job.id);button.disabled=true;button.textContent='Удаляем…';
    try{
      await request('/api/marketing/jobs/'+job.id+'/delete',{method:'POST',body:'{}'});
      if(selectedJob===job.id)clearPreview();
      await refresh();
    }catch(e){if(view())panel.querySelector('#mk-error').textContent=e.message;}
    finally{deleting.delete(job.id);button.disabled=false;button.textContent='Удалить';}
  }
  function jobRow(j){
    const row=h('div','mk-row'),col=h('div',''),name=h('strong','',j.name||'Видео');name.title=j.name||'Видео';
    col.append(name,h('small','',new Date(j.createdAt).toLocaleString('ru-RU')));if(j.error)col.append(h('small','',j.error));
    const actions=h('div','mk-row-actions');row.append(col,actions);
    if(j.status==='ready'&&/^\/api\/marketing\/preview\/\d{1,16}$/.test(j.previewUrl||'')){
      const play=h('button','mk-play','Смотреть');play.type='button';play.addEventListener('click',()=>showPreview(j));actions.append(play);
    }else actions.append(h('span','mk-pill',(statuses[j.status]||'Неизвестно')+(j.status==='processing'?' · '+Number(j.progress||0)+'%':'')));
    if(/^\d{1,16}$/.test(j.id||'')){const del=h('button','mk-delete','Удалить');del.type='button';del.disabled=deleting.has(j.id);del.addEventListener('click',()=>deleteJob(j,del));actions.append(del);}
    return row;
  }
  async function refresh(){
    if(!view())return;
    const seq=++generation,btn=panel.querySelector('#mk-refresh');btn.disabled=true;
    try{
      const data=await request('/api/marketing/status');if(seq!==generation||!view())return;
      panel.querySelector('#mk-connection').textContent=data.transport==='webhook'?(data.connected?'Telegram подключён':'Готов к привязке'):data.pollerReady===false?'Приёмщик не запущен':data.connected?'Бот подключён':'Ожидает настройки';
      panel.querySelector('#mk-bot-state').textContent=data.transport==='webhook'?(data.connected?(data.pollerReady===false?'Приём включён · рендерер ожидается':'Подключён через Telegram'):'Нужна привязка владельца'):data.pollerReady===false?'Ожидает облачный приёмщик':data.connected?'Подключён':data.canPair?'Нужна привязка владельца':'Ожидает настройки сервера';
      panel.querySelector('#mk-renderer-state').textContent=data.rendererOnline?'Облачный рендерер подключён':data.rendererOnline===false?'Облачный рендерер не отвечает. Используйте ручную сборку.':'Проверяем рендерер…';
      panel.querySelector('#mk-pair').hidden=!data.canPair;
      panel.querySelector('#mk-upload').hidden=!(data.connected&&data.directUpload);
      if(data.connected){pairGeneration++;panel.querySelector('#mk-pair-message').replaceChildren();panel.querySelector('#mk-pair-btn').disabled=false;}
      panel.querySelector('#mk-insert').textContent=data.insertConfigured?(data.insert?.name||'Вставка сохранена')+(data.insert?.size?' · '+mb(data.insert.size):''):'Не задана';
      panel.querySelector('#mk-quota').textContent=data.quota?'Свободно '+mb(data.quota.available)+' из '+mb(data.quota.capacity):'';
      const all=Array.isArray(data.jobs)?data.jobs:[],jobs=all.filter(j=>!j.isInsert),insertJobs=all.filter(j=>j.isInsert);
      panel.querySelector('#mk-insert-jobs').replaceChildren(...insertJobs.map(jobRow));
      panel.querySelectorAll('#mk-counts b').forEach((n,i)=>n.textContent=jobs.filter(j=>j.status===['queued','processing','ready'][i]).length);
      const rows=jobs.map(jobRow);
      panel.querySelector('#mk-jobs').replaceChildren(...(rows.length?rows:[h('div','mk-empty','Здесь появятся видео из Telegram.')]));
      panel.querySelector('#mk-error').textContent='';
    }catch(e){if(seq===generation&&view()){panel.querySelector('#mk-connection').textContent='Нет связи с модулем';panel.querySelector('#mk-jobs').replaceChildren(h('div','mk-empty','Сервер видеозадач ещё не подключён.'));panel.querySelector('#mk-error').textContent=e.message;}}
    finally{if(seq===generation)btn.disabled=false;}
  }
  return {open(root,api){panel=root;request=api;if(!panel.querySelector('.mk-shell'))layout();clearInterval(refreshTimer);refresh();refreshTimer=setInterval(()=>{if(view()&&!document.hidden)refresh();},10000);},close(){clearInterval(refreshTimer);generation++;pairGeneration++;panel?.querySelector('#mk-pair-message')?.replaceChildren();if(panel?.querySelector('#mk-pair-btn'))panel.querySelector('#mk-pair-btn').disabled=false;clearPreview();}};
})();

