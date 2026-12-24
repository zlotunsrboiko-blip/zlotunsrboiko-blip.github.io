'use strict';
const $ = selector => document.querySelector(selector);
const state = {credentials: null, permissions: {}, ordersPage: null, historyPage: null, chatsPage: null, historyQuery: '', chatsQuery: '', activeChat: null, messagesPage: null, messages: [], draftMessages: new Map(), sent: new Set(), uncertain: new Set(), epoch: 0};
const labels = {PROCESSING:'В обработке', DELIVERED:'Доставлен', CANCELLED:'Отменён', DELIVERY:'Доставка', PICKUP:'В пункте выдачи', UNPAID:'Ожидает оплаты', PLACING:'Оформляется', RESERVED:'Зарезервирован', NEW:'Новый чат', WAITING_FOR_PARTNER:'Ждёт вашего ответа', WAITING_FOR_CUSTOMER:'Ждёт покупателя', WAITING_FOR_ARBITER:'На рассмотрении', WAITING_FOR_MARKET:'Ждёт Маркета', FINISHED:'Чат завершён'};
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function button(text, action, className='button') { const b=el('button',className,text);b.type='button';b.addEventListener('click',action);return b; }
function notice(text) { $('#notice').textContent=text;$('#notice').hidden=!text; }
let toastTimer;
function toast(text) { $('#toast').textContent=text;$('#toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,6500); }
function empty(root,title,description) { const box=el('div','empty');box.append(el('h2','',title),el('p','',description));root.replaceChildren(box); }
function day(date=new Date()) { const offset=date.getTimezoneOffset()*60000;return new Date(date-offset).toISOString().slice(0,10); }
function formatDate(value) { if(!value)return 'Дата не указана';const date=new Date(value);return Number.isNaN(date.getTime())?String(value):date.toLocaleString('ru-RU',{dateStyle:'medium',timeStyle:'short'}); }
function money(value) { if(!value || value.value==null)return 'Сумма не указана';try{return new Intl.NumberFormat('ru-RU',{style:'currency',currency:value.currencyId==='RUR'?'RUB':value.currencyId||'RUB',maximumFractionDigits:2}).format(value.value);}catch{return `${value.value} ${value.currencyId||''}`;} }
function badge(status) { return el('span',`badge ${status==='DELIVERED'?'green':status==='CANCELLED'?'red':status==='FINISHED'?'gray':''}`,labels[status]||status||'Нет статуса'); }
async function api(path, options={}) {
  const epoch=state.epoch,c=state.credentials||{};
  const {blob=false,raw=false,...fetchOptions}=options;
  let response;
  try { response=await fetch(window.serviceUrl(path),{...fetchOptions,cache:'no-store',headers:{'Content-Type':raw?'application/octet-stream':'application/json','X-App-Request':'digital-goods',...(c.token?{Authorization:`Bearer ${c.token}`}:{'X-Market-Key':c.key||'','X-App-Password':encodeURIComponent(c.password||'')}),'X-Business-Id':c.business||'','X-Campaign-Id':c.campaign||''}}); }
  catch { const e=new Error(options.method==='POST'?'Связь прервалась. Проверьте результат в Маркете перед повторной отправкой.':'Сервер недоступен. Проверьте соединение.');e.uncertain=options.method==='POST';throw e; }
  if(epoch!==state.epoch)throw new Error('Вход завершён.');
  if(blob && response.ok){if(!/^video\/mp4(?:;|$)/i.test(response.headers.get('Content-Type')||''))throw new Error('Сервер не вернул MP4.');const media=await response.blob();if(epoch!==state.epoch)throw new Error('Вход завершён.');return media;}
  let data;
  try { data=await response.json(); } catch { const e=new Error('Не удалось прочитать ответ сервера. При отправке проверьте результат в Маркете перед повтором.');e.uncertain=options.method==='POST';throw e; }
  if(!response.ok||data.error){const error=new Error(data.error||'Не удалось выполнить запрос.');error.status=response.status;error.uncertain=data.uncertain||(options.method==='POST'&&response.status>=500);throw error;}return data;
}
function switchTab(tab) { document.querySelectorAll('[data-tab]').forEach(b=>{b.classList.toggle('active',b.dataset.tab===tab);if(b.dataset.tab===tab)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');});document.querySelectorAll('.panel').forEach(p=>p.hidden=p.id!==`${tab}-panel`);notice(''); }
function field(labelText, tag='input', props={}) {const label=el('label','',labelText),input=el(tag);Object.assign(input,props);label.append(input);return {label,input};}
function visibilityToggle(input,showText='Показать пароль',hideText='Скрыть пароль') {const toggle=button(showText,()=>{const show=input.type==='password';input.type=show?'text':'password';toggle.textContent=show?hideText:showText;toggle.setAttribute('aria-pressed',String(show));},'button quiet password-toggle');input.insertAdjacentElement('afterend',toggle);return toggle;}
function orderHead(order) {
  const id=order.id??order.orderId,head=el('div','order-head'),left=el('div');left.append(badge(order.status));if(order.fake)left.append(el('span','badge test','Тестовый'));
  left.append(el('h2','',`Заказ № ${id}`),el('p','order-meta',`Создан ${formatDate(order.creationDate||order.createdAt)}`));
  const actions=el('div','order-actions');actions.append(button('Переписка',()=>openOrderChats(id),'button quiet'));
  head.append(left,actions);return head;
}
async function openOrderChats(id) {$('#chat-order').value=id;$('#chat-waiting').checked=false;switchTab('chats');await loadChats(false);}
function buildOrder(order) {
  const id=String(order.id??order.orderId),card=el('article','card order-card');card.dataset.orderId=id;card.append(orderHead(order));
  const form=el('form','order-body');card.append(form);
  const buyer=el('div','buyer-data');const buyerButton=button('Показать покупателя',async()=>{buyerButton.disabled=true;try{const data=await api(`/api/buyer?orderId=${id}`);buyer.textContent=data.buyer?[data.buyer.lastName,data.buyer.firstName,data.buyer.middleName,data.buyer.phone].filter(Boolean).join(' · ')||'Имя не передано Маркетом':data.unavailable;}catch(e){buyer.textContent=e.message;}finally{buyerButton.disabled=false;}},'button quiet');
  card.querySelector('.order-actions').append(buyerButton);form.append(buyer);
  if(state.sent.has(id)||state.uncertain.has(id)){form.append(el('p','success',state.sent.has(id)?'Ключи приняты Маркетом. Ожидаем обновления статуса в истории.':'Ответ на отправку не получен. Проверьте результат в Маркете перед повтором.'));return card;}
  if(['STEAM_GIFT','CHAT'].includes(order.delivery?.digitalGoods?.type)){form.append(el('p','notice','Этот товар передаётся через Steam или чат. Используйте кабинет Маркета для завершения такой доставки.'));return card;}
  if(!order.items?.length){form.append(el('p','error-text','Маркет не вернул состав заказа. Обновите список.'));return card;}
  if(state.permissions.inventoryEnabled){const reserve=button(order.fake?'Подготовить тест из пула':'Запустить вручную, если автовыдача задержалась',async()=>{reserve.disabled=true;try{await api('/api/pool/prepare',{method:'POST',body:JSON.stringify({orderId:id,test:!!order.fake})});switchTab('ledger');await loadLedger();toast(order.fake?'Тестовый товар зарезервирован. Проверьте его в учёте заказов.':'Товар подготовлен. Фоновая система отправит его сама в течение минуты.');}catch(e){notice(e.message);}finally{reserve.disabled=false;}},'button');form.append(reserve);}
  const inputs=[];
  for(const item of order.items){
    const group=el('fieldset','item-form'),legend=el('legend','',item.offerName||item.offerId||'Цифровой товар');group.append(legend);
    group.append(el('p','hint',`${item.count} шт. · Артикул: ${item.offerId||'не указан'} · ID ${item.id}`));
    const grid=el('div','fields'),codes=field(Number(item.count)===1?'Ключ или данные для покупателя':'Ключи — по одному на строку','textarea',{rows:4,required:true,spellcheck:false,placeholder:Number(item.count)===1?'Вставьте ключ или блок данных целиком':'Один ключ на каждую единицу товара'});
    codes.label.append(el('small','hint',Number(item.count)===1?'Многострочный блок будет отправлен как один товар.':`Нужно ключей: ${item.count}.`));
    const expires=new Date();expires.setDate(expires.getDate()+7);
    const until=field('Активировать до','input',{type:'date',required:true,min:day(),value:day(expires)});until.label.append(el('small','hint','По умолчанию — 7 дней от сегодняшней даты.'));
    grid.append(codes.label,until.label);const slip=field('Инструкция покупателю','textarea',{rows:3,required:true,maxLength:10000,placeholder:'Где и как использовать товар'});group.append(grid,slip.label);form.append(group);inputs.push({item,codes:codes.input,until:until.input,slip:slip.input});
  }
  const confirm=field('','input',{type:'checkbox',required:true});confirm.label.className='check';confirm.label.append(document.createTextNode('Я проверил данные и готов отправить их покупателю.'));form.append(confirm.label);
  const error=el('p','error-text'),footer=el('div','send-footer'),submit=el('button','button primary','Отправить покупателю');submit.type='submit';submit.disabled=!state.permissions.canDeliver;
  footer.append(el('p','',state.permissions.canDeliver?'Данные выдачи сохраняются в закрытом учёте заказов, если подключено хранилище.':'У ключа нет права «Обработка заказов и учёт товаров».'),submit);form.append(error,footer);
  form.addEventListener('submit',async e=>{e.preventDefault();if(!form.reportValidity()||submit.disabled)return;error.textContent='';
    const items=inputs.map(({item,codes,until,slip})=>({id:item.id,codes:Number(item.count)===1?[codes.value.trim()]:codes.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean),slip:slip.value.trim(),activate_till:until.value}));
    const mismatch=items.find((x,i)=>x.codes.length!==Number(inputs[i].item.count));if(mismatch){error.textContent='Количество ключей должно совпадать с количеством товара.';return;}
    submit.disabled=true;submit.textContent='Отправляем…';
    try{const result=await api('/api/deliver',{method:'POST',body:JSON.stringify({orderId:id,items,test:!!order.fake})});state.sent.add(id);form.replaceChildren(el('p','success',result.message));toast('Ключи приняты Маркетом');}
    catch(e){error.textContent=e.message;if(e.uncertain){state.uncertain.add(id);submit.textContent='Проверьте результат в Маркете';}else{submit.disabled=false;submit.textContent='Отправить покупателю';}}
  });return card;
}
let ordersBusy=false,historyBusy=false,chatsBusy=false,chatGeneration=0;
async function loadOrders(more=false){if(ordersBusy)return;ordersBusy=true;$('#refresh-orders').disabled=true;$('#more-orders').disabled=true;notice('');
  try{const p=new URLSearchParams({fake:String($('#test-orders').checked)});if(more&&state.ordersPage)p.set('pageToken',state.ordersPage);const data=await api(`/api/orders?${p}`);if(!more)$('#orders').replaceChildren();if(data.orders.length&&$('#orders .empty'))$('#orders').replaceChildren();data.orders.forEach(o=>$('#orders').append(buildOrder(o)));state.ordersPage=data.nextPageToken;$('#more-orders').hidden=!state.ordersPage;$('#orders-count').textContent=`Загружено: ${$('#orders').querySelectorAll('.order-card').length}`;if(!$('#orders').querySelector('.order-card'))empty($('#orders'),'Нет заказов на отправку',state.ordersPage?'На этой странице цифровых заказов нет. Загрузите следующую.':'Нажмите «Обновить», когда появится новый заказ.');}catch(e){notice(e.message);if(!$('#orders').children.length)empty($('#orders'),'Не удалось загрузить заказы','Проверьте подключение и нажмите «Обновить».');}finally{ordersBusy=false;$('#refresh-orders').disabled=false;$('#more-orders').disabled=false;}}
function historyCard(order){const id=order.id??order.orderId,card=el('article','card order-card');card.append(orderHead(order));const items=el('div','history-items');for(const item of order.items||[]){const row=el('div','history-item');row.append(el('span','',item.offerName||item.offerId||'Товар'),el('span','',`${item.count} шт.`));items.append(row);}card.append(items);const foot=el('div','history-footer');foot.append(el('span','',order.cancelRequested?'Покупатель запросил отмену':order.substatus?`Этап Маркета: ${order.substatus}`:'Цифровая доставка'),el('span','total',money(order.prices?.payment)));card.append(foot);return card;}
async function loadHistory(more=false){if(historyBusy)return;historyBusy=true;$('#history-filter button').disabled=true;$('#more-history').disabled=true;notice('');
  try{if(!more){const p=new URLSearchParams({from:$('#history-from').value,to:$('#history-to').value,status:$('#history-status').value,orderId:$('#history-order').value.trim()});state.historyQuery=p.toString();}const p=new URLSearchParams(state.historyQuery);if(more&&state.historyPage)p.set('pageToken',state.historyPage);const data=await api(`/api/history?${p}`);if(!more)$('#history').replaceChildren();if(data.orders.length&&$('#history .empty'))$('#history').replaceChildren();data.orders.forEach(o=>$('#history').append(historyCard(o)));state.historyPage=data.nextPageToken;$('#more-history').hidden=!state.historyPage;if(!$('#history').querySelector('.order-card'))empty($('#history'),'Заказов не найдено',state.historyPage?'На этой странице цифровых заказов нет. Загрузите следующую.':'Измените даты или найдите заказ по номеру.');}catch(e){notice(e.message);}finally{historyBusy=false;$('#history-filter button').disabled=false;$('#more-history').disabled=false;}}
function chatTitle(chat){return chat.context?.orderId?`Заказ № ${chat.context.orderId}`:chat.context?.type==='RETURN'?`Возврат № ${chat.context.returnId}`:chat.orderId?`Заказ № ${chat.orderId}`:chat.context?.customer?.name||'Обращение покупателя';}
function chatRow(chat){const row=button('',()=>openChat(chat.chatId),'chat-row');row.dataset.chatId=chat.chatId;row.append(el('strong','',chatTitle(chat)),el('small','',chat.context?.customer?.name||`Чат № ${chat.chatId}`),el('small','',formatDate(chat.updatedAt)),badge(chat.status));if(chat.type==='ARBITRAGE')row.append(el('small','','Спор'));return row;}
async function loadChats(more=false){if(chatsBusy)return;chatsBusy=true;$('#refresh-chats').disabled=true;$('#chat-filter button').disabled=true;$('#more-chats').disabled=true;notice('');
  try{if(!more){state.chatsQuery=new URLSearchParams({orderId:$('#chat-order').value.trim(),waiting:String($('#chat-waiting').checked)}).toString();}const p=new URLSearchParams(state.chatsQuery);if(more&&state.chatsPage)p.set('pageToken',state.chatsPage);const data=await api(`/api/chats?${p}`);if(!more)$('#chats').replaceChildren();if(data.chats.length&&$('#chats .empty'))$('#chats').replaceChildren();data.chats.forEach(c=>$('#chats').append(chatRow(c)));state.chatsPage=data.nextPageToken;$('#more-chats').hidden=!state.chatsPage;if(!$('#chats').querySelector('.chat-row'))empty($('#chats'),'Переписки нет','Попробуйте убрать фильтры. Если чата по заказу ещё нет, он не появится в списке.');}catch(e){notice(e.message);}finally{chatsBusy=false;$('#refresh-chats').disabled=false;$('#chat-filter button').disabled=false;$('#more-chats').disabled=false;}}
function saveReply(){const text=$('#reply-text');if(text&&state.activeChat)state.draftMessages.set(String(state.activeChat),text.value);}
function renderMessages(root){root.replaceChildren();const sorted=[...state.messages].sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt)||a.messageId-b.messageId);for(const m of sorted){const bubble=el('article',`message ${m.sender==='PARTNER'?'mine':''}`);bubble.append(el('div','message-meta',`${{PARTNER:'Вы',CUSTOMER:'Покупатель',MARKET:'Маркет',SUPPORT:'Поддержка'}[m.sender]||'Сообщение'} · ${formatDate(m.createdAt)}`),el('div','message-text',m.message||''));for(const file of m.payload||[]){try{const url=new URL(file.url);if(url.protocol!=='https:')continue;const a=el('a','',file.name||'Вложение');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';bubble.append(a);}catch{}}root.append(bubble);}if(!sorted.length)root.append(el('p','muted','Сообщений пока нет.'));root.scrollTop=root.scrollHeight;}
async function openChat(id,more=false){saveReply();const generation=++chatGeneration;state.activeChat=String(id);document.querySelectorAll('.chat-row').forEach(r=>r.classList.toggle('selected',r.dataset.chatId===String(id)));const root=$('#conversation');if(!more)empty(root,'Загружаем переписку…','');
  try{const p=new URLSearchParams({chatId:id});if(more&&state.messagesPage)p.set('pageToken',state.messagesPage);const data=await api(`/api/chat?${p}`);if(generation!==chatGeneration)return;state.messages=more?[...new Map([...state.messages,...data.messages].map(m=>[m.messageId,m])).values()]:data.messages;state.messagesPage=data.nextPageToken;const chat=data.chat;root.replaceChildren();
    const head=el('div','conversation-head'),title=el('div');title.append(el('h2','',chatTitle(chat)),el('p','',`${chat.context?.customer?.name||'Покупатель'} · ${labels[chat.status]||chat.status}`));head.append(title,button('Обновить',()=>openChat(id)));root.append(head);
    const messages=el('div','messages');messages.setAttribute('aria-live','polite');renderMessages(messages);root.append(messages);if(state.messagesPage)root.append(button('Загрузить ещё сообщения',()=>openChat(id,true),'button more'));
    if(chat.status==='FINISHED'||!state.permissions.canChat){root.append(el('p','permission-note',chat.status==='FINISHED'?'Чат завершён. Можно просмотреть историю.':'Для ответа нужно право «Общение с покупателями» у API-ключа.'));return;}
    const form=el('form','reply-form'),text=field('Ответ покупателю','textarea',{id:'reply-text',rows:3,required:true,maxLength:4096,placeholder:'Напишите сообщение…',value:state.draftMessages.get(String(id))||''});form.append(text.label);const error=el('p','error-text'),footer=el('div','reply-footer'),count=el('small','',`${text.input.value.length} / 4096`),send=el('button','button primary','Отправить ответ');send.type='submit';footer.append(count,send);form.append(error,footer);root.append(form);
    text.input.addEventListener('input',()=>{count.textContent=`${text.input.value.length} / 4096`;state.draftMessages.set(String(id),text.input.value);});
    form.addEventListener('submit',async e=>{e.preventDefault();if(send.disabled||!text.input.value.trim())return;const message=text.input.value.trim();send.disabled=true;text.input.disabled=true;send.textContent='Отправляем…';error.textContent='';try{await api('/api/message',{method:'POST',body:JSON.stringify({chatId:id,message})});state.draftMessages.delete(String(id));text.input.value='';toast('Ответ отправлен покупателю');if(state.activeChat===String(id))await openChat(id);}catch(e){error.textContent=e.message;send.disabled=!!e.uncertain;send.textContent=e.uncertain?'Обновите чат и проверьте отправку':'Отправить ответ';text.input.disabled=false;}});
    if(innerWidth<761&&!more)root.scrollIntoView({behavior:'smooth',block:'start'});
  }catch(e){if(generation===chatGeneration)empty(root,'Не удалось открыть переписку',e.message);}}
document.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>{switchTab(b.dataset.tab);if(b.dataset.tab==='history')loadHistory();if(b.dataset.tab==='chats')loadChats();}));
// Ask before replacing an order form that contains unsent data.
$('#refresh-orders').addEventListener('click',()=>{if([...document.querySelectorAll('#orders textarea')].some(x=>x.value)&&!confirm('Обновить список? Введённые, но не отправленные данные будут очищены.'))return;loadOrders();});
$('#test-orders').addEventListener('change',()=>{if([...document.querySelectorAll('#orders textarea')].some(x=>x.value)&&!confirm('Переключить заказы? Введённые данные будут очищены.')){$('#test-orders').checked=!$('#test-orders').checked;return;}loadOrders();});
$('#more-orders').addEventListener('click',()=>loadOrders(true));$('#more-history').addEventListener('click',()=>loadHistory(true));$('#more-chats').addEventListener('click',()=>loadChats(true));
$('#history-filter').addEventListener('submit',e=>{e.preventDefault();loadHistory();});$('#chat-filter').addEventListener('submit',e=>{e.preventDefault();loadChats();});$('#refresh-chats').addEventListener('click',()=>loadChats());
let rememberAvailable=false;
function savedSessionKey(){return 'digital-goods-session:'+new URL(window.serviceUrl('/api/session'),location.href).origin;}
function forgetSavedSession(){try{localStorage.removeItem(savedSessionKey());}catch{}}
function readSavedSession(){
  try{const session=JSON.parse(localStorage.getItem(savedSessionKey())||'null');if(session&&/^[a-f0-9]{64}$/.test(session.token)&&Number.isFinite(session.expiresAt)&&session.expiresAt>Date.now())return session;}catch{}
  forgetSavedSession();return null;
}
async function showWorkspace(){
  $('#api-key').value='';$('#app-password').value='';$('#login').hidden=true;$('#workspace').hidden=false;$('#logout').hidden=false;if($('#marketing-toggle'))$('#marketing-toggle').hidden=false;
  $('#logout').title=state.credentials?.token?'Выйти и забыть это устройство':'Выйти';
  $('#account-label').textContent=`Магазин ${state.permissions.campaignId}`;await loadOrders();
}
$('#login-form').addEventListener('submit',async e=>{
  e.preventDefault();if($('#login-button').disabled)return;
  $('#login-button').disabled=true;$('#login-error').textContent='';
  state.credentials={key:$('#api-key').value.trim(),business:$('#business-id').value.trim(),campaign:$('#campaign-id').value.trim(),password:$('#app-password').value};
  try{
    state.permissions=await api('/api/config');
    if(rememberAvailable&&$('#remember-device').checked){
      const session=await api('/api/session',{method:'POST',body:'{}'});
      // Save only the opaque, expiring session. Password and API key remain unsaved.
      state.credentials={token:session.token,business:state.permissions.businessId,campaign:state.permissions.campaignId};
      try{localStorage.setItem(savedSessionKey(),JSON.stringify({token:session.token,expiresAt:session.expiresAt}));}
      catch{toast('Вы вошли, но браузер запретил запоминание устройства. После закрытия страницы потребуется пароль.');}
    }else forgetSavedSession();
    await showWorkspace();
  }catch(error){state.credentials=null;$('#login-error').textContent=error.message;}
  finally{$('#login-button').disabled=false;}
});
$('#logout').addEventListener('click',async()=>{
  if(!confirm('Выйти и забыть вход на этом устройстве? Неотправленные данные будут очищены.'))return;
  $('#logout').disabled=true;
  try{
    if(state.credentials?.token)try{await api('/api/session/logout',{method:'POST',body:'{}'});}catch(error){if(error.status!==401)throw error;}
    window.marketingWorkspace?.close();forgetSavedSession();state.epoch++;state.credentials=null;
    document.querySelectorAll('#orders textarea,#reply-text').forEach(input=>input.value='');location.reload();
  }catch{notice('Не удалось завершить вход на сервере. Проверьте соединение и нажмите «Выйти» ещё раз.');$('#logout').disabled=false;}
});
visibilityToggle($('#api-key'),'Показать API-ключ','Скрыть API-ключ');visibilityToggle($('#app-password'));
window.addEventListener('beforeunload',e=>{if([...document.querySelectorAll('#orders textarea,#reply-text')].some(x=>x.value)){e.preventDefault();e.returnValue='';}});
const workspaceReady=(async()=>{
  await window.connectionReady;const today=new Date(),start=new Date();start.setDate(start.getDate()-29);$('#history-from').value=day(start);$('#history-to').value=day(today);
  try{
    const response=await fetch(window.serviceUrl('/api/settings'),{cache:'no-store'});if(!response.ok)throw new Error('settings');const settings=await response.json();
    $('#business-id').value=settings.businessId;$('#campaign-id').value=settings.campaignId;$('#business-id').readOnly=!!settings.businessId;$('#campaign-id').readOnly=!!settings.campaignId;$('#password-field').hidden=!settings.passwordRequired;$('#app-password').required=settings.passwordRequired;
    rememberAvailable=!!settings.rememberDeviceAvailable;$('#remember-field').hidden=!rememberAvailable;
    if(!rememberAvailable)$('#login-hint').textContent='Пароль и API-ключ хранятся только в памяти открытой страницы.';
    if(settings.serverKeyConfigured){$('#api-key').required=false;$('#api-key').placeholder='Ключ уже задан на сервере';}
    if(settings.demo){$('#demo-banner').hidden=false;$('#api-key').value='demo-key';}
    const session=rememberAvailable?readSavedSession():null;
    if(session){
      $('#login-button').textContent='Восстанавливаем вход…';state.credentials={token:session.token,business:settings.businessId,campaign:settings.campaignId};
      try{state.permissions=await api('/api/config');await showWorkspace();}
      catch(error){state.credentials=null;if(error.status===401)forgetSavedSession();$('#login-error').textContent=error.status===401?'Срок входа истёк. Введите пароль ещё раз.':error.message+' Сохранённый вход можно повторить, обновив страницу.';}
    }
  }catch{$('#login-error').textContent='Сервер недоступен. Обновите страницу.';}
  finally{$('#login-button').textContent='Открыть заказы';$('#login-button').disabled=false;}
})();

let marketingOpen=false, marketingPreviousTab='orders', marketingLoad;
const marketingToggle=document.querySelector('#marketing-toggle');
if(marketingToggle) marketingToggle.addEventListener('click',async()=>{
  if(!state.credentials)return;
  marketingOpen=!marketingOpen;
  marketingToggle.textContent=marketingOpen?'Продажи':'Реклама';
  marketingToggle.setAttribute('aria-pressed',String(marketingOpen));
  if(!marketingOpen){window.marketingWorkspace?.close();document.body.classList.remove('marketing-mode');$('.tabs').hidden=false;switchTab(marketingPreviousTab);return;}
  marketingPreviousTab=$('[data-tab].active')?.dataset.tab||'orders';
  $('.tabs').hidden=true;document.body.classList.add('marketing-mode');
  let panel=$('#marketing-panel');
  if(!panel){panel=el('section','panel');panel.id='marketing-panel';panel.append(el('p','muted','Открываем рекламный кабинет…'));$('#workspace').append(panel);}
  switchTab('marketing');
  if(!marketingLoad)marketingLoad=new Promise((resolve,reject)=>{
    const base=location.hostname.endsWith('.github.io')?'./public/':'./';
    const css=document.createElement('link');css.rel='stylesheet';css.href=base+'marketing.css?v=12';
    const js=document.createElement('script');js.src=base+'marketing.js?v=12';js.async=true;
    js.onload=resolve;js.onerror=()=>{js.remove();css.remove();reject(new Error('Не удалось загрузить рекламу.'));};
    document.head.append(css,js);
  }).catch(e=>{marketingLoad=null;throw e;});
  try{await marketingLoad;if(marketingOpen)window.marketingWorkspace.open(panel,api);}
  catch(e){if(marketingOpen)panel.replaceChildren(el('p','error-text',e.message+' Переключитесь и попробуйте снова.'));}
});

workspaceReady;

