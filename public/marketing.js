'use strict';
window.marketingWorkspace=(()=>{
  let panel,request,generation=0,refreshTimer,mediaUrl,previewGeneration=0,pairGeneration=0;
  const h=(tag,cls,txt)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n;};
  const statuses={queued:'В очереди',processing:'Рендеринг',ready:'Готово',failed:'Ошибка',cancelled:'Отменено',uncertain:'Проверить отправку'};
  const view=()=>panel&&!panel.hidden&&document.body.classList.contains('marketing-mode');
  function layout(){
    panel.innerHTML=`
      <div class="mk-shell">
        <header class="mk-head"><div class="mk-heading"><span class="mk-kicker"><span class="mk-orbit"></span> DIGITAL GOODS / STUDIO</span><h1>Рекламный кабинет</h1><p>Видео, задачи и результаты — в одном пространстве.</p></div><div class="mk-chip"><i></i><span id="mk-connection">Проверяем подключение</span></div></header>
        <div class="mk-grid">
          <section class="mk-card mk-queue"><div class="mk-card-title"><div><h2>Очередь роликов</h2></div><button class="mk-btn" id="mk-refresh" type="button" aria-label="Обновить очередь">↻</button></div><div id="mk-counts" class="mk-counts"><div><b>—</b><span>В очереди</span></div><div><b>—</b><span>В работе</span></div><div><b>—</b><span>Готово</span></div></div><div id="mk-jobs" class="mk-jobs" aria-live="polite"><p class="mk-muted">Загрузка задач…</p></div></section>
          <section class="mk-card mk-preview"><h2>Рекламная вставка</h2><div class="mk-stage" aria-label="Схема: затемнённый стоп-кадр и вставка в центре"><div class="mk-stage-back"></div><div class="mk-interlude"><span>ВСТАВКА</span><strong>YOUR<br>AD</strong><small>MP4 / MOV</small></div><div class="mk-stage-index">9:16</div></div><div class="mk-timeline" aria-label="Начало, вставка, продолжение"><span></span><i></i><span></span></div><div class="mk-meta"><span>Стоп-кадр · 50%</span><span>Затемнение + blur</span></div><p class="mk-muted" id="mk-insert">Файл вставки пока не подключён.</p></section>
          <section class="mk-card mk-input"><h2>Telegram</h2><p class="mk-muted">Отправьте боту MP4 или MOV с разрешённым к использованию материалом. Длительность не ограничена заранее; облачный Telegram Bot API скачивает до 20 МБ на файл. Чтобы заменить рекламу, нажмите в боте «Заменить рекламу» или отправьте <code>/insert</code>, затем пришлите один файл. Подпись не нужна, можно поделиться из галереи.</p><div id="mk-bot-state" class="mk-pill">Ожидает подключения</div><div id="mk-pair" hidden><button type="button" class="mk-btn" id="mk-pair-btn">Подключить Telegram</button><p class="mk-muted" id="mk-pair-message"></p></div><p class="mk-muted">Команды: /status, /cancel, /cancel all.</p></section>
          <section class="mk-card mk-output"><h2>Готовое видео</h2><p class="mk-muted">Выберите готовый ролик в очереди. Видео загружается только по запросу. Публикация отключена.</p><div id="mk-player" aria-live="polite"></div></section>
        </div><p id="mk-error" class="mk-error" role="status"></p>
      </div>`;
    panel.querySelector('#mk-refresh').addEventListener('click',refresh);
    panel.querySelector('#mk-pair-btn').addEventListener('click',pair);
  }
  function clearPreview(){previewGeneration++;if(mediaUrl){URL.revokeObjectURL(mediaUrl);mediaUrl=null;}panel?.querySelector('#mk-player')?.replaceChildren();}
  async function showPreview(job){
    clearPreview();const seq=previewGeneration,player=panel.querySelector('#mk-player');
    player.replaceChildren(h('p','mk-muted','Загрузка видео…'));
    try{const blob=await request(job.previewUrl,{blob:true});if(seq!==previewGeneration||!view())return;
      mediaUrl=URL.createObjectURL(blob);const video=h('video','mk-video');video.controls=true;video.playsInline=true;video.preload='metadata';video.src=mediaUrl;
      const title=h('p','mk-muted',job.name||'Видео');const close=h('button','mk-play','Закрыть');close.type='button';close.addEventListener('click',clearPreview);player.replaceChildren(title,video,close);
      player.scrollIntoView({block:'nearest'});
    }catch(e){if(seq===previewGeneration&&view())player.replaceChildren(h('p','mk-error',e.message));}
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
  async function refresh(){
    if(!view())return;
    const seq=++generation,btn=panel.querySelector('#mk-refresh');btn.disabled=true;
    try{
      const data=await request('/api/marketing/status');if(seq!==generation||!view())return;
      panel.querySelector('#mk-connection').textContent=data.transport==='webhook'?(data.connected?'Telegram подключён':'Готов к привязке'):data.pollerReady===false?'Приёмщик не запущен':data.connected?'Бот подключён':'Ожидает настройки';
      panel.querySelector('#mk-bot-state').textContent=data.transport==='webhook'?(data.connected?(data.pollerReady===false?'Приём включён · рендерер ожидается':'Подключён через Telegram'):'Нужна привязка владельца'):data.pollerReady===false?'Ожидает облачный приёмщик':data.connected?'Подключён':data.canPair?'Нужна привязка владельца':'Ожидает настройки сервера';
      panel.querySelector('#mk-pair').hidden=!data.canPair;
      if(data.connected){pairGeneration++;panel.querySelector('#mk-pair-message').replaceChildren();panel.querySelector('#mk-pair-btn').disabled=false;}
      panel.querySelector('#mk-insert').textContent=data.insertConfigured?'Файл вставки сохранён':'Файл вставки не задан.';
      const jobs=Array.isArray(data.jobs)?data.jobs:[];
      panel.querySelectorAll('#mk-counts b').forEach((n,i)=>n.textContent=jobs.filter(j=>j.status===['queued','processing','ready'][i]).length);
      const rows=jobs.map(j=>{const row=h('div','mk-row');const col=h('div','');const name=h('strong','',j.name||'Видео');name.title=j.name||'Видео';col.append(name,h('small','',new Date(j.createdAt).toLocaleString('ru-RU')));if(j.error)col.append(h('small','',j.error));row.append(col);if(j.status==='ready'&&/^\/api\/marketing\/preview\/\d{1,16}$/.test(j.previewUrl||'')){const play=h('button','mk-play','Смотреть');play.type='button';play.addEventListener('click',()=>showPreview(j));row.append(play);}else row.append(h('span','mk-pill',(statuses[j.status]||'Неизвестно')+(j.status==='processing'?' · '+Number(j.progress||0)+'%':'')));return row;});
      panel.querySelector('#mk-jobs').replaceChildren(...(rows.length?rows:[h('div','mk-empty','Здесь появятся видео из Telegram.')]));
      panel.querySelector('#mk-error').textContent='';
    }catch(e){if(seq===generation&&view()){panel.querySelector('#mk-connection').textContent='Нет связи с модулем';panel.querySelector('#mk-jobs').replaceChildren(h('div','mk-empty','Сервер видеозадач ещё не подключён.'));panel.querySelector('#mk-error').textContent=e.message;}}
    finally{if(seq===generation)btn.disabled=false;}
  }
  return {open(root,api){panel=root;request=api;if(!panel.querySelector('.mk-shell'))layout();clearInterval(refreshTimer);refresh();refreshTimer=setInterval(()=>{if(view()&&!document.hidden)refresh();},10000);},close(){clearInterval(refreshTimer);generation++;pairGeneration++;panel?.querySelector('#mk-pair-message')?.replaceChildren();if(panel?.querySelector('#mk-pair-btn'))panel.querySelector('#mk-pair-btn').disabled=false;clearPreview();}};
})();
