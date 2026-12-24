'use strict';
window.marketingWorkspace=(()=>{
  let panel,request,generation=0,refreshTimer,mediaUrl,previewGeneration=0;
  const h=(tag,cls,txt)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n;};
  const statuses={queued:'В очереди',processing:'Рендеринг',ready:'Готово',failed:'Ошибка',uncertain:'Проверить отправку'};
  const view=()=>panel&&!panel.hidden&&document.body.classList.contains('marketing-mode');
  function layout(){
    panel.innerHTML=`
      <div class="mk-shell">
        <header class="mk-head"><div class="mk-heading"><span class="mk-kicker"><span class="mk-orbit"></span> DIGITAL GOODS / STUDIO</span><h1>Рекламный кабинет</h1><p>Видео, задачи и результаты — в одном пространстве.</p></div><div class="mk-chip"><i></i><span id="mk-connection">Проверяем подключение</span></div></header>
        <div class="mk-grid">
          <section class="mk-card mk-queue"><div class="mk-card-title"><div><span class="mk-label">01 / ПРОИЗВОДСТВО</span><h2>Очередь роликов</h2></div><button class="mk-btn" id="mk-refresh" type="button" aria-label="Обновить очередь">↻</button></div><div id="mk-counts" class="mk-counts"><div><b>—</b><span>В очереди</span></div><div><b>—</b><span>В работе</span></div><div><b>—</b><span>Готово</span></div></div><div id="mk-jobs" class="mk-jobs" aria-live="polite"><p class="mk-muted">Загрузка задач…</p></div></section>
          <section class="mk-card mk-preview"><span class="mk-label">02 / ПРЕДПРОСМОТР</span><h2>Рекламная вставка</h2><div class="mk-stage" aria-label="Схема: затемнённый стоп-кадр и вставка в центре"><div class="mk-stage-back"></div><div class="mk-interlude"><span>ВСТАВКА</span><strong>YOUR<br>AD</strong><small>MP4 / MOV</small></div><div class="mk-stage-index">9:16</div></div><div class="mk-timeline" aria-label="Начало, вставка, продолжение"><span></span><i></i><span></span></div><div class="mk-meta"><span>Стоп-кадр · 50%</span><span>Затемнение + blur</span></div><p class="mk-muted" id="mk-insert">Файл вставки пока не подключён.</p></section>
          <section class="mk-card mk-input"><span class="mk-label">03 / ВХОДЯЩИЕ</span><h2>Telegram</h2><p class="mk-muted">Отправьте боту MP4 или MOV с разрешённым к использованию материалом. Файл с подписью <code>/insert</code> обновляет рекламную вставку.</p><div id="mk-bot-state" class="mk-pill">Ожидает подключения</div></section>
          <section class="mk-card mk-output"><span class="mk-label">04 / РЕЗУЛЬТАТ</span><h2>Готовое видео</h2><p class="mk-muted">Выберите готовый ролик в очереди. Видео загружается только по запросу. Публикация отключена.</p><div id="mk-player" aria-live="polite"></div></section>
        </div><p id="mk-error" class="mk-error" role="status"></p>
      </div>`;
    panel.querySelector('#mk-refresh').addEventListener('click',refresh);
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
  async function refresh(){
    if(!view())return;
    const seq=++generation,btn=panel.querySelector('#mk-refresh');btn.disabled=true;
    try{
      const data=await request('/api/marketing/status');if(seq!==generation||!view())return;
      panel.querySelector('#mk-connection').textContent=data.connected?'Бот подключён':'Ожидает настройки';
      panel.querySelector('#mk-bot-state').textContent=data.connected?'Подключён':'Нужен новый бот';
      panel.querySelector('#mk-insert').textContent=data.insertConfigured?'Файл вставки сохранён':'Файл вставки не задан.';
      const jobs=Array.isArray(data.jobs)?data.jobs:[];
      panel.querySelectorAll('#mk-counts b').forEach((n,i)=>n.textContent=jobs.filter(j=>j.status===['queued','processing','ready'][i]).length);
      const rows=jobs.map(j=>{const row=h('div','mk-row');const col=h('div','');col.append(h('strong','',j.name||'Видео'),h('small','',new Date(j.createdAt).toLocaleString('ru-RU')));row.append(col);if(j.status==='ready'&&/^\/api\/marketing\/preview\/\d{1,16}$/.test(j.previewUrl||'')){const play=h('button','mk-play','Смотреть');play.type='button';play.addEventListener('click',()=>showPreview(j));row.append(play);}else row.append(h('span','mk-pill',statuses[j.status]||'Неизвестно'));return row;});
      panel.querySelector('#mk-jobs').replaceChildren(...(rows.length?rows:[h('div','mk-empty','Здесь появятся видео из Telegram.')]));
      panel.querySelector('#mk-error').textContent='';
    }catch(e){if(seq===generation&&view()){panel.querySelector('#mk-connection').textContent='Нет связи с модулем';panel.querySelector('#mk-jobs').replaceChildren(h('div','mk-empty','Сервер видеозадач ещё не подключён.'));panel.querySelector('#mk-error').textContent=e.message;}}
    finally{if(seq===generation)btn.disabled=false;}
  }
  return {open(root,api){panel=root;request=api;if(!panel.querySelector('.mk-shell'))layout();clearInterval(refreshTimer);refresh();refreshTimer=setInterval(()=>{if(view()&&!document.hidden)refresh();},10000);},close(){clearInterval(refreshTimer);generation++;clearPreview();}};
})();
