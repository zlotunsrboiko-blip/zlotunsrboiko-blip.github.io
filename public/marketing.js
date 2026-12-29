'use strict';
window.marketingWorkspace=(()=>{
  const localRenderURL=new URL('local-render.html?v=14',document.currentScript.src).href;
  let panel,request,generation=0,refreshTimer,previewGeneration=0,pairGeneration=0,uploadController;
  let snapshot,filter='all',mediaUrl,previewRequest,selectedJob,modeBusy=false,stale=true;
  const deleting=new Set(),sending=new Set(),localReceipts=new Map();
  const $=selector=>panel.querySelector(selector);
  const h=(tag,cls,txt)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n;};
  const action=(text,handler,cls='mk-btn')=>{const b=h('button',cls,text);b.type='button';b.addEventListener('click',handler);return b;};
  const view=()=>panel&&!panel.hidden&&document.body.classList.contains('marketing-mode');
  const services={instagram:'Instagram',tiktok:'TikTok',youtube:'YouTube'};
  const channelName=c=>[services[c.service]||c.service,(c.service==='youtube'&&c.displayName)||c.name||c.channel].filter(Boolean).join(' / ');
  const statuses={queued:'В очереди',processing:'Монтаж',ready:'Готово',failed:'Ошибка',cancelled:'Отменено',uncertain:'Проверить отправку'};
  const stages={claimed:'Запуск',source_id_issued:'Получение видео',insert_id_issued:'Получение вставки',inputs_downloaded:'Файлы загружены',validated:'Монтаж',encoded:'Сохранение MP4',uploading:'Передача MP4',retry_wait:'Повторная попытка',retry_limit:'Лимит попыток',failed:'Сбой',ready:'Готово'};
  const mb=n=>(Number(n)/1e6).toLocaleString('ru-RU',{maximumFractionDigits:1})+'\u00a0МБ';
  const date=value=>value&&Number.isFinite(+new Date(value))?new Date(value).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):'';
  const idOK=id=>/^\d{1,16}$/.test(String(id));
  const post=body=>({method:'POST',body:JSON.stringify(body)});
  const icons={
    add:'M12 5v14M5 12h14',refresh:'M20 5v6h-6 M20 11a8 8 0 1 0-2 7',
    close:'M6 6l12 12M18 6 6 18',del:'M4 6h16M9 6V3h6v3m-9 0 1 15h10l1-15M10 10v7m4-7v7',
    play:'M7 4v16l13-8Z',download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
    film:'M3 4h18v16H3ZM7 4v16M17 4v16M3 9h4M3 15h4M17 9h4m-4 6h4',
    telegram:'M2 11 22 3l-4 18-7-6-4 3v-5Zm5 2 9-5-5 7',
    swap:'M3 8h17l-5-5m6 13H4l5 5',arrow:'M6 18 18 6M6 6h12v12',
    scissors:'M8 8a3.3 3.3 0 1 1-4-5 3.3 3.3 0 0 1 4 5L21 20M8 16a3.3 3.3 0 1 0-4 5 3.3 3.3 0 0 0 4-5L21 4',
    check:'M4 12l5 5L20 6',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
    alert:'M12 8v5m0 3v.2M12 2 1.5 21h21Z',
    route:'M4 5h8l6 7h3m-3 0-6 7H4m13-11 4 4-4 4'
  };
  function icon(key){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',icons[key]);svg.append(path);
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');return svg;
  }
  function layout(){
    panel.innerHTML=`
      <div class="mk-shell">
        <header class="mk-head">
          <div><h1>Рекламный кабинет</h1>
            <div class="mk-connections" role="status"><span id="mk-connection">Проверяем Telegram…</span><span id="mk-renderer-state">Проверяем монтаж…</span></div>
          </div>
          <div class="mk-actions">
            <a id="mk-local-render" class="mk-btn" target="_blank" rel="noopener" data-icon="scissors">Ручная сборка</a>
            <button type="button" class="mk-btn mk-primary" id="mk-add" data-icon="add" disabled>Добавить видео</button>
          </div>
        </header>
        <p id="mk-error" class="mk-error" role="alert"></p>
        <p id="mk-notice" class="mk-muted" role="status"></p>
        <div class="mk-layout">
          <section class="mk-queue" aria-labelledby="mk-queue-heading">
            <div class="mk-between"><h2 id="mk-queue-heading">Очередь роликов</h2>
              <button type="button" class="mk-btn mk-icon" id="mk-refresh" data-icon="refresh" aria-label="Обновить очередь" title="Обновить очередь"></button>
            </div>
            <div class="mk-filters" role="group" aria-label="Фильтр роликов">
              <button type="button" data-filter="all" aria-pressed="true">Все <span></span></button>
              <button type="button" data-filter="active" aria-pressed="false">В работе <span></span></button>
              <button type="button" data-filter="ready" aria-pressed="false">Готовы <span></span></button>
              <button type="button" data-filter="issues" aria-pressed="false">Ошибки <span></span></button>
            </div>
            <div id="mk-jobs" class="mk-jobs"><p class="mk-muted">Загрузка задач…</p></div>
            <div class="mk-storage" id="mk-quota"></div>
          </section>
          <aside class="mk-tools" aria-label="Настройки видеомонтажа">
            <section>
              <h2 data-icon="film">Рекламная вставка</h2>
              <div class="mk-between mk-ad">
                <span id="mk-insert">Проверяем…</span>
                <button id="mk-replace" type="button" class="mk-btn" data-icon="swap" disabled>Заменить</button>
              </div>
              <div id="mk-insert-jobs" class="mk-jobs"></div>
            </section>
            <section>
              <h2 data-icon="route">Автопубликация</h2>
              <p id="mk-auto-status" role="status">Проверяем режим…</p>
              <details id="mk-auto-info">
                <summary>Каналы и описание</summary>
                <div id="mk-auto-data"></div>
                <button type="button" id="mk-auto-toggle" class="mk-btn" disabled>Изменить режим</button>
              </details>
              <p id="mk-auto-error" role="alert" class="mk-error"></p>
            </section>
            <section>
              <h2 data-icon="telegram">Telegram</h2>
              <a class="mk-link" href="https://t.me/ZlotunVideoStudioBot" target="_blank" rel="noopener noreferrer" data-icon="arrow">@ZlotunVideoStudioBot</a>
              <div id="mk-pair" hidden><button type="button" class="mk-btn" id="mk-pair-btn">Подключить Telegram</button><p class="mk-muted" id="mk-pair-message"></p></div>
              <p class="mk-muted">Через бота до 20 МБ на файл. Для больших видео выберите «Добавить видео».</p>
              <details><summary>Команды бота</summary>
                <dl>
                  <dt>/insert</dt><dd>В течение 30 минут отправьте один файл. Прозрачный MOV отправляйте как документ без сжатия.</dd>
                  <dt>/cancel</dt><dd>Выйти из режима замены. В обычном режиме отменит последнюю незавершённую отправку или альбом.</dd>
                  <dt>/cancel ID</dt><dd>Отменить одну задачу по номеру из очереди.</dd>
                  <dt>/status</dt><dd>Проверить прогресс.</dd>
                </dl>
              </details>
            </section>
          </aside>
        </div>
        <dialog id="mk-upload" aria-labelledby="mk-upload-heading">
          <div class="mk-between"><h2 id="mk-upload-heading">Добавить видео</h2><button class="mk-btn mk-icon" id="mk-upload-close" data-icon="close" type="button" aria-label="Закрыть загрузку"></button></div>
          <label>Что загрузить<select id="mk-upload-kind"><option value="source">Исходник для монтажа</option><option value="insert">Рекламная вставка</option><option value="ready">Готовое видео без монтажа</option></select></label>
          <p id="mk-upload-info" class="mk-muted"></p>
          <label>Видеофайл<input id="mk-upload-file" type="file" accept="video/mp4,video/quicktime,.mp4,.mov"></label>
          <label class="mk-check" id="mk-remember" hidden><input type="checkbox" checked>Сохранить копию для ручной сборки в этом браузере</label>
          <progress id="mk-upload-bar" max="100" value="0" aria-label="Ход загрузки" hidden></progress>
          <p class="mk-muted" id="mk-upload-progress" role="status"></p>
          <div class="mk-actions"><button class="mk-btn mk-primary" id="mk-upload-send" type="button" disabled>Загрузить</button><button class="mk-btn" id="mk-upload-cancel" type="button">Отмена</button></div>
        </dialog>
        <dialog id="mk-output" aria-labelledby="mk-file-name">
          <div class="mk-between"><h2 id="mk-file-name"></h2><button id="mk-close" type="button" class="mk-btn mk-icon" data-icon="close" aria-label="Закрыть просмотр" autofocus></button></div>
          <div class="mk-result"><div id="mk-player" aria-live="polite"></div><section id="mk-buffer"></section></div>
        </dialog>
      </div>`;
    panel.querySelectorAll('[data-icon]').forEach(n=>n.prepend(icon(n.dataset.icon)));
    $('#mk-local-render').href=localRenderURL;
    $('#mk-refresh').addEventListener('click',refresh);
    $('#mk-pair-btn').addEventListener('click',pair);
    $('#mk-close').addEventListener('click',clearPreview);
    $('#mk-output').addEventListener('cancel',e=>{e.preventDefault();clearPreview();});
    $('#mk-auto-toggle').addEventListener('click',toggleMode);
    $('#mk-add').addEventListener('click',()=>showUpload('source'));
    $('#mk-replace').addEventListener('click',()=>showUpload('insert'));
    $('#mk-upload-kind').addEventListener('change',uploadInfo);
    $('#mk-upload-file').addEventListener('change',uploadInfo);
    $('#mk-upload-send').addEventListener('click',upload);
    $('#mk-upload-cancel').addEventListener('click',cancelUpload);
    $('#mk-upload-close').addEventListener('click',cancelUpload);
    $('#mk-upload').addEventListener('cancel',e=>{e.preventDefault();cancelUpload();});
    panel.querySelectorAll('[data-filter]').forEach(b=>b.addEventListener('click',()=>{filter=b.dataset.filter;drawJobs();}));
    window.addEventListener('beforeunload',event=>{
      if(uploadController||sending.size){event.preventDefault();event.returnValue='';}
    });
  }
  function clearPreview(){
    previewGeneration++;selectedJob=null;previewRequest?.abort();previewRequest=null;
    $('#mk-output').close();
    $('#mk-player').replaceChildren();$('#mk-buffer').replaceChildren();
    if(mediaUrl){URL.revokeObjectURL(mediaUrl);mediaUrl=null;}
  }
  async function showPreview(job){
    clearPreview();selectedJob=job.id;
    const seq=previewGeneration,player=$('#mk-player');
    $('#mk-file-name').textContent=job.name||'Видео №'+job.id;
    player.replaceChildren(h('p','mk-muted','Загрузка видео…'));
    $('#mk-output').showModal();$('#mk-output').scrollTop=0;
    attachBuffer(job,seq);
    previewRequest=new AbortController();
    try{
      const blob=await request(job.previewUrl,{blob:true,signal:previewRequest.signal});
      if(seq!==previewGeneration||!view())return;
      mediaUrl=URL.createObjectURL(blob);
      const video=h('video','mk-video');video.controls=true;video.playsInline=true;video.preload='metadata';video.src=mediaUrl;
      video.setAttribute('aria-label',job.name||'Готовое видео');
      const download=h('a','mk-btn','Скачать MP4');download.prepend(icon('download'));
      download.download='video-'+job.id+'.mp4';download.href=mediaUrl;
      player.replaceChildren(video,download,h('span','mk-muted',mb(blob.size)));
      video.addEventListener('error',()=>player.append(h('p','mk-error','Браузер не воспроизводит этот файл. Скачайте MP4.')),{once:true});
    }catch(e){if(seq===previewGeneration&&view())player.replaceChildren(h('p','mk-error',e.message),action('Повторить просмотр',()=>showPreview(job)));}
  }

  function publicationLink(row){
    if(row.state!=='published'||row.uncertain||!row.publishedUrl)return;
    try{
      const url=new URL(row.publishedUrl),host=url.hostname.replace(/^(www|m)\./,'');
      if(url.protocol!=='https:'||url.username||url.password||url.port)return;
      if(row.service==='instagram'&&host==='instagram.com'&&/^\/(?:[\w.]+\/)?(?:p|reels?|tv)\/[\w-]+\/?$/.test(url.pathname))return url.href;
      if(row.service==='tiktok'&&host==='tiktok.com'&&/^\/@[\w.]+\/video\/\d+\/?$/.test(url.pathname))return url.href;
      if(row.service==='youtube'&&((host==='youtu.be'&&/^\/[\w-]+$/.test(url.pathname))||
        (host==='youtube.com'&&(/^\/shorts\/[\w-]+\/?$/.test(url.pathname)||(url.pathname==='/watch'&&/^[\w-]+$/.test(url.searchParams.get('v')||''))))))return url.href;
    }catch{}
  }
  function receipt(row){
    const link=publicationLink(row),status=String(row.status||'').toLowerCase();
    let label;
    if(row.uncertain||row.state==='uncertain')label='Нет подтверждения. Проверьте Buffer перед повтором.';
    else if(row.state==='sending')label='Отправляем в Buffer';
    else if(row.state==='failed')label='Ошибка отправки';
    else if(row.state==='draft'||status==='draft')label=status==='needs_approval'?'На согласовании':'Черновик сохранён. Выбрать время можно в Buffer.';
    else if(link)label='Опубликовано';
    else if(row.state==='reminder'||row.reminder)label='Напоминание. Завершите публикацию вручную.';
    else if(row.state==='scheduled')label='Запланировано';
    else if(row.duplicate)label='Повторная отправка заблокирована';
    else label='Buffer принял видео. Публикация не подтверждена.';
    const item=h('div','mk-receipt');
    item.append(h('strong','',channelName(row)),h('div',row.uncertain||row.ok===false?'mk-warn':'',label));
    if(row.error&&!label.includes(row.error))item.append(h('div','mk-error',row.error));
    if(row.refreshError)item.append(h('div','mk-warn',row.refreshError));
    if(row.postId)item.append(h('small','','ID '+row.postId+(row.status?' / '+row.status:'')));
    if(row.dueAt&&!link)item.append(h('small','','По расписанию '+date(row.dueAt)));
    if(link&&row.publishedAt)item.append(h('small','','Публикация '+date(row.publishedAt)));
    else if(row.updatedAt)item.append(h('small','','Обновлено '+date(row.updatedAt)));
    if(link){const a=h('a','mk-link','Открыть публикацию');a.href=link;a.target='_blank';a.rel='noopener noreferrer';a.prepend(icon('arrow'));item.append(a);}
    return item;
  }
  async function attachBuffer(job,seq){
    const box=$('#mk-buffer'),heading=h('div','mk-between'),history=h('div','mk-history'),form=h('form','mk-buffer-form');
    const pending=()=>sending.has(job.id);
    const reload=action('Обновить',load);
    heading.append(h('h2','','Buffer'),reload);
    box.replaceChildren(heading,history,form);
    const active=()=>view()&&seq===previewGeneration&&form.isConnected;
    const checks=[],title=h('input'),caption=h('textarea'),titleWrap=h('label','','Заголовок для YouTube'),captionWrap=h('label','','Описание');
    const check=text=>{const label=h('label','mk-check'),input=h('input');input.type='checkbox';label.append(input,h('span','',text));return {label,input};};
    const ai=check('Видео содержит материалы, созданные ИИ'),promotional=check('Реклама своего бизнеса в TikTok');
    promotional.input.checked=true;title.maxLength=100;caption.rows=3;caption.maxLength=2000;
    titleWrap.append(title);captionWrap.append(caption);
    const note=h('p','mk-muted'),status=h('div','mk-muted'),actions=h('div','mk-actions');
    status.setAttribute('role','status');
    const draft=action('Сохранить черновик',()=>submit('draft'),'mk-btn mk-primary'),queue=action('По расписанию',()=>submit('queue'));
    actions.append(draft,queue);
    const selected=()=>checks.filter(x=>x.input.checked&&!x.input.disabled);
    function options(){
      const chosen=selected(),paused=chosen.some(x=>x.c.paused);
      titleWrap.hidden=!chosen.some(x=>x.c.service==='youtube');
      promotional.label.hidden=!chosen.some(x=>x.c.service==='tiktok');
      draft.disabled=!chosen.length||chosen.length>3||pending();
      queue.disabled=draft.disabled||paused;
      note.textContent=chosen.length>3?'Выберите до трёх каналов.':paused?'Очередь канала на паузе. Доступен черновик.':'Черновик остаётся в Buffer. Расписание использует ближайшее свободное время каждого канала.';
    }
    function clearTitleError(){if(status.textContent==='Укажите заголовок для YouTube.')status.replaceChildren();}
    title.addEventListener('input',clearTitleError);
    form.addEventListener('change',()=>{clearTitleError();options();});
    form.addEventListener('submit',e=>e.preventDefault());
    function lock(locked){
      for(const x of checks)x.input.disabled=locked||x.blocked;
      for(const el of [title,caption,ai.input,promotional.input,reload])el.disabled=locked;
      options();
    }
    function draw(data,rows,canSend){
      history.replaceChildren(...rows.map(receipt));
      checks.length=0;form.replaceChildren();
      if(!canSend)return;
      if(!data?.configured){form.append(h('p','mk-muted','Buffer не настроен.'));return;}
      if(!data.channels?.length){form.append(h('p','mk-muted','Нет доступных каналов. Проверьте подключения в Buffer.'));return;}
      for(const c of data.channels){
        const blocked=rows.some(r=>r.channelId===c.id&&(r.state!=='failed'||r.duplicate||r.uncertain||r.postId));
        if(blocked)continue;
        const reason=c.disconnected?'нет связи':c.locked?'заблокирован':c.paused?'очередь на паузе':c.reminder?'вручную':'';
        const item=check(channelName(c)+(reason?' ('+reason+')':''));
        item.input.value=c.id;
        checks.push({...item,c,blocked:!!(c.disconnected||c.locked)});
        form.append(item.label);
      }
      if(checks.some(x=>!x.blocked))form.append(titleWrap,captionWrap,ai.label,promotional.label,note,actions);
      form.append(status);lock(pending());
    }
    async function load(){
      if(reload.disabled)return;
      reload.disabled=true;const saved=localReceipts.get(job.id)||[];
      if(!history.children.length)history.append(h('p','mk-muted','Проверяем историю отправок…'));
      lock(true);
      const [past,current]=await Promise.allSettled([request('/api/marketing/buffer/history/'+job.id),request('/api/marketing/buffer/channels')]);
      if(!active())return;
      const available=Array.isArray(past.value?.results),rows=available?[...past.value.results]:[];
      for(const r of localReceipts.get(job.id)||saved)if(!rows.some(row=>row.channelId===r.channelId))rows.push(r);
      status.replaceChildren();
      draw(current.value,rows,available&&!!current.value);
      if(!available)history.append(h('p','mk-error','История недоступна. Обновите её перед отправкой, чтобы исключить дубли.'));
      if(current.reason)history.append(h('p','mk-error','Не удалось получить каналы. '+current.reason.message));
      if(pending())history.append(h('p','mk-muted','Идёт отправка. Обновите статус через несколько секунд.'));
      reload.disabled=false;
    }
    async function submit(mode){
      if(!active()||pending()||draft.disabled||(mode==='queue'&&queue.disabled))return;
      const chosen=selected();
      if(!titleWrap.hidden&&!title.value.trim()){status.textContent='Укажите заголовок для YouTube.';title.focus();return;}
      const text=mode==='draft'?'Сохранить в Buffer без публикации?':'Запланировать публикацию по расписанию Buffer?';
      if(!confirm(text+'\n'+job.name+'\n'+chosen.map(x=>channelName(x.c)+(x.c.reminder?' (напоминание)':'')).join('\n')+'\n\nПодтвердите право на использование видео.'))return;
      sending.add(job.id);lock(true);status.textContent='Передаём готовое видео…';
      const previous=localReceipts.get(job.id)||[],result=[];
      try{
        const data=await request('/api/marketing/buffer/submit',post({jobId:job.id,channelIds:chosen.map(x=>x.c.id),text:caption.value,title:title.value.trim(),mode,confirmed:true,ai:ai.input.checked,promotional:promotional.input.checked}));
        for(const x of chosen){
          const row=data.results?.find(r=>r.channelId===x.c.id);
          result.push(row?{...row,mode:row.mode||mode,state:row.state||(row.ok&&mode==='draft'?'draft':row.ok?'accepted':row.uncertain?'uncertain':'failed')}:{channelId:x.c.id,channel:x.c.name,service:x.c.service,uncertain:true,state:'uncertain'});
        }
      }catch(e){
        if(e.uncertain)for(const x of chosen)result.push({channelId:x.c.id,channel:x.c.name,service:x.c.service,state:'uncertain',uncertain:true});
        else status.textContent=e.message;
      }finally{
        sending.delete(job.id);
        const guarded=result.filter(r=>r.ok||r.duplicate||r.uncertain||r.postId);
        localReceipts.set(job.id,[...previous.filter(r=>!guarded.some(x=>x.channelId===r.channelId)),...guarded]);
        if(active()){
          for(const x of chosen)if(guarded.some(r=>r.channelId===x.c.id)){x.input.checked=false;x.blocked=true;}
          if(result.length)status.replaceChildren(...result.map(receipt));
          lock(false);
        }else if(view()&&selectedJob===job.id)attachBuffer(job,previewGeneration);
      }
    }
    await load();
  }
  function drawMode(){
    const a=snapshot?.automation,b=$('#mk-auto-toggle'),details=$('#mk-auto-info'),info=$('#mk-auto-data');
    const known=typeof a?.enabled==='boolean'&&!stale;
    const state=$('#mk-auto-status');
    state.textContent=!known?'Статус режима недоступен':a.pausedReason?'Приостановлена. '+a.pausedReason:a.enabled?'Включена для новых видео из Telegram':'Выключена';
    state.className=!known||a?.pausedReason?'mk-warn':a.enabled?'mk-ok':'mk-muted';
    details.hidden=!known;b.disabled=!known||modeBusy;
    if(!known)return;
    b.textContent=a.enabled?'Выключить автопубликацию':'Включить автопубликацию';
    const list=h('ul','mk-channels');
    for(const c of a.channels||[])list.append(h('li','',channelName(c)));
    info.replaceChildren(list,h('p','mk-muted',a.text));
    if(a.title)info.append(h('p','mk-muted','Заголовок YouTube — '+a.title));
    if(a.enabled&&a.since)info.append(h('p','mk-muted','С '+date(a.since)));
    info.append(h('p','mk-muted','После монтажа Buffer сразу получит новые видео владельца из Telegram. Старая очередь, вставки и загрузки из кабинета исключены.'));
    if(a.enabled)info.append(h('p','mk-muted','До готовности ролика можно отменить монтаж и отправку командой /cancel ID в боте. Подставьте номер задачи.'));
    if(!a.enabled&&(!a.text||a.channels?.length!==3)){
      b.disabled=true;info.append(h('p','mk-warn','Для включения нужны три настроенных канала и описание.'));
    }
  }
  async function toggleMode(){
    if(modeBusy||stale||$('#mk-auto-toggle').disabled)return;
    const a=snapshot.automation,enabled=!a.enabled;
    const message=enabled?'Включить немедленную отправку через Buffer в три канала?\n'+a.channels.map(channelName).join('\n')+'\n\n'+a.text+'\n\nТолько новые видео владельца из Telegram после включения. Загружайте только свои или разрешённые материалы. Старая очередь и загрузки с сайта исключены.':'Отключить автопубликацию? Уже переданные в Buffer публикации сохранятся.';
    if(!confirm(message))return;
    modeBusy=true;drawMode();$('#mk-auto-error').textContent='';
    try{
      const data=await request('/api/marketing/automation',post({enabled,confirmed:true}));
      if(data.automation?.enabled!==enabled)throw Error('Сервер не подтвердил режим.');
      snapshot.automation=data.automation;
    }catch(e){$('#mk-auto-error').textContent=e.uncertain?'Нет подтверждения. Проверьте состояние режима перед повтором.':e.message;}
    finally{modeBusy=false;drawMode();refresh();}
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
      const copy=h('button','mk-btn','Копировать команду');copy.type='button';copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(code.textContent);copy.textContent='Скопировано';}catch{copy.textContent='Выделите команду вручную';}});
      message.replaceChildren(h('span','','Код действует 10 минут. Отправьте команду своему боту: '),code,h('br'),copy,h('br'),link);
    }catch(e){if(seq===pairGeneration&&view())message.textContent=e.message;}finally{if(seq===pairGeneration)button.disabled=false;}
  }
  function showUpload(kind){
    if(!uploadController){
      $('#mk-upload-kind').value=kind;$('#mk-upload-file').value='';
      uploadInfo();
    }
    $('#mk-upload').showModal();
  }
  function cancelUpload(){
    if(uploadController){uploadController.abort();return;}
    $('#mk-upload').close();
  }
  function uploadInfo(){
    const kind=$('#mk-upload-kind').value,node=$('#mk-upload-file'),file=node.files[0],ready=kind==='ready';
    const quota=snapshot?.quota,output=snapshot?.previewQuota,max=output?.maxFileSize||30000000;
    node.accept=ready?'video/mp4,.mp4':'video/mp4,video/quicktime,.mp4,.mov';
    $('#mk-upload-heading').textContent=kind==='insert'?'Заменить вставку':'Добавить видео';
    $('#mk-upload-info').textContent=(ready?'Только MP4 до '+mb(max)+'. Видео сразу появится в готовых.':
      kind==='insert'?'Выберите MOV с прозрачностью или MP4. Текущая вставка останется до успешной замены.':
      'MP4 или MOV. Монтаж запустится с сохранённой вставкой.')+' Автопубликация здесь отключена.';
    $('#mk-remember').hidden=kind!=='insert';
    const send=$('#mk-upload-send'),progress=$('#mk-upload-progress');
    $('#mk-upload-bar').hidden=true;
    let message='';
    if(!snapshot?.directUpload||stale)message='Обновите очередь и проверьте доступность загрузки.';
    else if(kind==='source'&&!snapshot.insertConfigured)message='Сначала добавьте рекламную вставку.';
    else if(file){
      if(!file.size)message='Файл пуст.';
      else if(ready&&(!/\.mp4$/i.test(file.name)||file.size>max))message='Нужен MP4 до '+mb(max)+'.';
      else if(!/\.(mp4|mov)$/i.test(file.name))message='Выберите MP4 или MOV.';
      else if(file.size>quota?.available)message='Для загрузки доступно только '+mb(quota.available)+'.';
      else if(ready&&file.size>output?.available)message='Для готовых роликов доступно только '+mb(output.available)+'.';
    }
    send.disabled=!!message||!file;
    progress.className=message?'mk-error':'mk-muted';
    progress.textContent=message||(file?file.name+' / '+mb(file.size):quota?'Доступно для загрузки '+mb(quota.available):'');
    $('#mk-upload-cancel').textContent='Отмена';
  }
  async function upload(){
    if(uploadController||!view())return;
    uploadInfo();if($('#mk-upload-send').disabled)return;
    const node=$('#mk-upload-file'),file=node.files[0],kind=$('#mk-upload-kind').value;
    const progress=$('#mk-upload-progress'),bar=$('#mk-upload-bar'),send=$('#mk-upload-send'),cancel=$('#mk-upload-cancel');
    const remember=$('#mk-remember input');
    let uploadId,finishing=false,completed=false;
    uploadController=new AbortController();const signal=uploadController.signal;
    node.disabled=$('#mk-upload-kind').disabled=remember.disabled=send.disabled=true;
    bar.hidden=false;bar.value=0;cancel.textContent='Остановить';
    const base='/api/marketing/upload';
    async function retry(path,options){
      for(let attempt=0;;attempt++){
        try{return await request(path,{...options,signal});}
        catch(e){
          if(signal.aborted||attempt>=2||(!e.uncertain&&e.status&&e.status<500))throw e;
          progress.textContent='Связь прервалась. Повторяем передачу…';
          await new Promise(resolve=>setTimeout(resolve,500*(attempt+1)));
        }
      }
    }
    try{
      progress.textContent='Подготовка загрузки…';
      const name=file.name.length>100?file.name.slice(0,95)+file.name.slice(-4):file.name;
      const start=await request(base+'/start',{...post({name,size:file.size,kind}),signal});
      if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(start.uploadId))throw new Error('Сервер не подтвердил загрузку.');
      uploadId=start.uploadId;
      if(start.chunkSize!==512*1024)throw new Error('Неожиданный размер фрагмента.');
      for(let i=0,offset=0;offset<file.size;i++,offset+=start.chunkSize){
        if(signal.aborted)throw new Error('Загрузка отменена');
        const blob=file.slice(offset,offset+start.chunkSize);
        const part=await retry(base+'/'+uploadId+'/chunk/'+i,{method:'POST',raw:true,body:blob});
        if(part.received!==offset+blob.size)throw new Error('Сервер не подтвердил фрагмент.');
        bar.value=Math.floor(100*part.received/file.size);
        progress.textContent=bar.value+'%  /  '+mb(part.received)+' из '+mb(file.size);
      }
      if(signal.aborted)throw new Error('Загрузка отменена');
      finishing=true;progress.textContent='Проверяем сохранение файла…';
      const end=await retry(base+'/'+uploadId+'/finish',{method:'POST'});
      if(!end.accepted||!idOK(end.jobId))throw new Error('Нет подтверждения приёма файла.');
      uploadId=null;completed=true;node.value='';filter='all';refresh();
      let text=(kind==='ready'?'Готовое видео сохранено':kind==='insert'?'Вставка принята на проверку':'Файл принят в очередь')+' №'+end.jobId+'.';
      if(kind==='insert'&&remember.checked){
        try{const {rememberAdvert}=await import(new URL('./local-render-store.js?v=13',localRenderURL).href);await rememberAdvert(file,'upload');text+=' Копия сохранена для ручной сборки в этом браузере.';}
        catch{text+=' Не удалось сохранить локальную копию.';}
      }
      progress.textContent=text;
    }catch(e){
      let aborted=false;
      if(uploadId){try{aborted=(await request(base+'/'+uploadId+'/abort',{method:'POST'})).aborted;}catch{}}
      if(finishing&&!aborted){
        node.value='';progress.textContent='Проверьте очередь перед повтором. Файл уже мог сохраниться.';refresh();
      }else progress.textContent=signal.aborted?'Загрузка остановлена.':e.uncertain?'Сервер не подтвердил передачу файла. Проверьте очередь.':e.message;
      progress.className='mk-error';
    }finally{
      uploadController=null;node.disabled=$('#mk-upload-kind').disabled=remember.disabled=false;
      send.disabled=completed||!node.files.length;cancel.textContent='Закрыть';
    }
  }
  async function deleteJob(job,button){
    if(deleting.has(job.id)||sending.has(job.id)||stale)return;
    if(!confirm('Удалить только «'+job.name+'» №'+job.id+' ('+date(job.createdAt)+')?\nЭто действие нельзя отменить. Уже переданные в Buffer публикации сохранятся.'))return;
    deleting.add(job.id);button.disabled=true;
    try{
      const data=await request('/api/marketing/jobs/'+job.id+'/delete',post({}));
      if(data.deleted!==true)throw Error('Сервер не подтвердил удаление.');
      if(selectedJob===job.id)clearPreview();
      $('#mk-notice').textContent='Удалено из кабинета: '+job.name+' №'+job.id+'.';
      await refresh();
    }catch(e){if(view())$('#mk-notice').textContent=e.uncertain?'Проверьте очередь перед повторным удалением.':e.message;}
    finally{deleting.delete(job.id);button.disabled=false;}
  }
  function jobRow(j){
    const row=h('div','mk-row'),col=h('div','mk-file'),name=h('strong','',j.name||'Видео');
    row.dataset.id=j.id;name.title=name.textContent;
    col.append(name,h('small','','№'+j.id+' / '+date(j.createdAt)));
    if(j.error)col.append(h('small','mk-error',j.error));
    const state=h('div','mk-state');
    const active=['processing','queued'].includes(j.status);
    const value=Math.min(100,Math.max(0,Number(j.progress)||0));
    const ready=j.status==='ready',error=j.status==='failed';
    const label=active&&stages[j.stage]||statuses[j.status]||'Неизвестно';
    const badge=h('span',ready?'mk-ok':error?'mk-error':active&&j.status==='processing'?'mk-warn':'',label+(j.status==='processing'?' '+value+'%':''));
    badge.prepend(icon(ready?'check':error?'alert':'clock'));state.append(badge);
    if(j.status==='processing'){
      const bar=h('progress');bar.max=100;bar.value=value;bar.setAttribute('aria-label','Монтаж '+name.textContent);state.append(bar);
      if(j.stageUpdatedAt)state.title='Последнее обновление '+date(j.stageUpdatedAt);
    }
    const actions=h('div','mk-actions');row.append(col,state,actions);
    if(ready&&idOK(j.id)&&j.previewUrl==='/api/marketing/preview/'+j.id){
      const play=action('Смотреть',()=>showPreview(j),'mk-btn mk-play');
      play.setAttribute('aria-label','Смотреть '+name.textContent);play.prepend(icon('play'));actions.append(play);
    }
    if(idOK(j.id)){
      const del=action('',()=>deleteJob(j,del),'mk-btn mk-icon mk-delete');del.append(icon('del'));
      del.disabled=deleting.has(j.id)||sending.has(j.id)||stale;
      del.title='Удалить '+name.textContent+' №'+j.id;del.setAttribute('aria-label',del.title);actions.append(del);
    }
    return row;
  }
  function drawJobs(){
    if(!snapshot)return;
    const all=snapshot.jobs||[],jobs=all.filter(j=>!j.isInsert),inserts=all.filter(j=>j.isInsert);
    const lists={all:jobs,active:jobs.filter(j=>['queued','processing'].includes(j.status)),ready:jobs.filter(j=>j.status==='ready'),issues:jobs.filter(j=>['failed','uncertain'].includes(j.status))};
    panel.querySelectorAll('[data-filter]').forEach(b=>{
      b.setAttribute('aria-pressed',String(filter===b.dataset.filter));b.querySelector('span').textContent=lists[b.dataset.filter].length;
    });
    function update(root,items,empty){
      const key=JSON.stringify([items,empty,stale,[...sending],[...deleting]]);
      if(root.viewKey===key)return;
      const active=root.contains(document.activeElement)?document.activeElement:null;
      const id=active?.closest('.mk-row')?.dataset.id;
      const rows=items.map(jobRow);
      root.replaceChildren(...(rows.length||!empty?rows:[h('div','mk-empty',empty)]));
      root.viewKey=key;
      if(active){
        const target=rows.find(row=>row.dataset.id===id)?.querySelector(active.classList.contains('mk-delete')?'.mk-delete':'.mk-play');
        (target||$('#mk-refresh')).focus({preventScroll:true});
      }
    }
    update($('#mk-insert-jobs'),inserts,'');
    update($('#mk-jobs'),lists[filter],jobs.length?'В этом разделе пока нет роликов.':'Добавьте видео с устройства или отправьте его боту в Telegram.');
  }
  function meter(label,q){
    const item=h('div'),bar=h('progress');
    const warn=q.capacity>0&&q.available*5<=q.capacity;
    bar.setAttribute('aria-label',label+' занято');bar.max=q.capacity;bar.value=q.capacity-q.available;
    const title=warn?label+' · занято '+Math.floor(100*bar.value/q.capacity)+'%':label;
    item.append(h('strong',warn?'mk-warn':'',title),bar,h('small','','Свободно '+mb(q.available)+' из '+mb(q.capacity)));
    return item;
  }
  async function refresh(){
    if(!view())return;
    const seq=++generation,btn=$('#mk-refresh');btn.disabled=true;
    try{
      const data=await request('/api/marketing/status',{signal:AbortSignal.timeout(15000)});
      if(seq!==generation||!view())return;
      snapshot=data;stale=false;
      const bot=$('#mk-connection'),renderer=$('#mk-renderer-state');
      const online=data.connected&&(data.transport==='webhook'||data.pollerReady!==false);
      bot.textContent=online?'Telegram подключён':data.connected?'Приём Telegram остановлен':data.canPair?'Привяжите Telegram':'Telegram недоступен';
      renderer.textContent=data.rendererOnline?'Монтаж доступен':data.rendererOnline===false?'Монтаж на ПК не отвечает':'Монтаж не подключён';
      for(const [el,ok] of [[bot,online],[renderer,data.rendererOnline]]){el.className=ok?'mk-ok':'mk-warn';el.prepend(icon(ok?'check':'alert'));}
      $('#mk-pair').hidden=!data.canPair;
      $('#mk-add').disabled=$('#mk-replace').disabled=!(data.connected&&data.directUpload);
      if(data.connected){pairGeneration++;$('#mk-pair-message').replaceChildren();$('#mk-pair-btn').disabled=false;}
      $('#mk-insert').textContent=data.insertConfigured?(data.insert?.name||'Вставка сохранена'):'Не задана';
      if(data.insert?.size)$('#mk-insert').append(h('small','',mb(data.insert.size)));
      $('#mk-quota').replaceChildren(...[data.quota&&meter('Загрузки',data.quota),data.previewQuota&&meter('Готовые видео',data.previewQuota)].filter(Boolean));
      drawJobs();drawMode();
      $('#mk-error').textContent='';
    }catch(e){
      if(seq!==generation||!view())return;
      stale=true;$('#mk-connection').textContent='Нет связи с кабинетом';$('#mk-renderer-state').textContent='';
      $('#mk-add').disabled=$('#mk-replace').disabled=true;
      $('#mk-error').textContent=(snapshot?'Показаны данные последней проверки. ':'')+e.message+' Обновите очередь.';
      if(snapshot)drawJobs();else $('#mk-jobs').replaceChildren(h('div','mk-empty','Не удалось получить очередь.'));
      drawMode();
    }finally{if(seq===generation)btn.disabled=false;}
  }
  return {
    open(root,api){
      panel=root;request=api;if(!$('.mk-shell'))layout();
      clearInterval(refreshTimer);refresh();
      refreshTimer=setInterval(()=>{if(view()&&!document.hidden&&!$('#mk-refresh').disabled)refresh();},10000);
    },
    close(){
      clearInterval(refreshTimer);generation++;pairGeneration++;
      if(panel){$('#mk-pair-message').replaceChildren();$('#mk-pair-btn').disabled=false;clearPreview();$('#mk-upload').close();}
    }
  };
})();
