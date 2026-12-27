import {BufferError,bufferChannels} from './buffer.js';
import {marketingStatus, marketingPreview, marketingPair, marketingDirectUpload, marketingDelete, marketingBuffer} from './marketing.js';
import {Inventory, StoreError} from './inventory.js';
import {SupplierError,supplierAccount,supplierProducts} from './supplier.js';
import {roboticAccount,roboticProducts} from './roboticvn.js';
import {SessionError,rememberDeviceAvailable,requestSession,createSession,verifySession,revokeSession} from './sessions.js';
import {StockError,stockConfig,stockDecision} from './stock-policy.js';
import {stockStates} from './stock-sync.js';
import {marketStocks} from './market-stock.js';
import {affordableSupplierStock} from './supplier-stock.js';
const ROOT = 'https://api.partner.market.yandex.ru';
const enabled=value=>value===true||String(value).toLowerCase()==='true';
export const securityHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self' blob:; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {...securityHeaders, 'Content-Type': 'application/json; charset=utf-8'}});
export class ApiError extends Error {
  constructor(message, status = 400, uncertain = false) { super(message); this.status = status; this.uncertain = uncertain; }
}
function id(value, label = 'Номер') {
  if (!/^\d+$/.test(String(value || '')) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new ApiError(`${label}: укажите положительное целое число.`);
  return Number(value);
}
function date(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '') || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new ApiError('Укажите существующую дату.');
  return value;
}
export async function body(req) {
  if (!req.headers.get('content-type')?.startsWith('application/json')) throw new ApiError('Ожидается JSON.');
  if (Number(req.headers.get('content-length')) > 512000) throw new ApiError('Слишком большой запрос.', 413);
  const reader = req.body?.getReader(), decoder = new TextDecoder();
  let text = '', length = 0;
  if (reader) {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 512000) { await reader.cancel(); throw new ApiError('Слишком большой запрос.', 413); }
      text += decoder.decode(value, {stream: true});
    }
    text += decoder.decode();
  }
  try { return JSON.parse(text); } catch { throw new ApiError('Некорректный JSON.'); }
}
function cursor(params, limit) {
  const query = new URLSearchParams({limit: String(limit)});
  const page = params.get('pageToken');
  if (page) { if (page.length > 4000) throw new ApiError('Некорректная страница.'); query.set('pageToken', page); }
  return query;
}
export async function equalSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc.encode(v))));
  const xx = new Uint8Array(x), yy = new Uint8Array(y); let diff = 0;
  for (let i = 0; i < xx.length; i++) diff |= xx[i] ^ yy[i];
  return diff === 0;
}
export function validateDelivery(input, order) {
  id(input?.orderId, 'Номер заказа');
  if (order.status !== 'PROCESSING') throw new ApiError('Заказ уже не ожидает отправки. Обновите список.', 409);
  if (order.delivery?.type !== 'DIGITAL') throw new ApiError('Этот заказ не является цифровым.');
  if (['CHAT', 'STEAM_GIFT'].includes(order.delivery?.digitalGoods?.type)) throw new ApiError('Для этого типа товара нужна доставка через чат или Steam, а не передача ключей.');
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100 || input.items.length !== order.items?.length) throw new ApiError('Передайте все товары заказа одним запросом.');
  const seen = new Set();
  return input.items.map((item, index) => {
    const itemId = Number(item?.id);
    const expected = order.items.find(x => x.id === itemId);
    if (!Number.isSafeInteger(itemId) || itemId < 0 || !expected || seen.has(itemId)) throw new ApiError('Некорректный или повторяющийся ID товара.');
    seen.add(itemId);
    const codes = Array.isArray(item.codes) ? item.codes.map(x => typeof x === 'string' ? x.trim() : '') : [];
    if (!codes.length || codes.length > 5000 || codes.some(x => !x) || new Set(codes).size !== codes.length) throw new ApiError(`Товар ${index + 1}: ключи не должны быть пустыми или повторяться.`);
    if (codes.length !== Number(expected.count ?? expected.quantity)) throw new ApiError(`Товар ${index + 1}: требуется ключей — ${expected.count ?? expected.quantity}, введено — ${codes.length}.`);
    const slip = typeof item.slip === 'string' ? item.slip.trim() : '';
    if (!slip || slip.length > 10000) throw new ApiError('Инструкция обязательна и должна быть не длиннее 10 000 символов.');
    const until = date(item.activate_till);
    if (until < new Date().toISOString().slice(0, 10)) throw new ApiError('Срок активации уже истёк.');
    return {id: itemId, codes, slip, activate_till: until};
  });
}
export async function handleApi(req, env, fetcher = fetch) {
  try {
    const url = new URL(req.url), p = url.searchParams, route = url.pathname;
    const settings = {businessId: env.YANDEX_BUSINESS_ID || '', campaignId: env.YANDEX_CAMPAIGN_ID || '', passwordRequired: !!env.APP_PASSWORD, demo: env.DEMO === 'true', inventoryEnabled:!!env.DB,supplierConfigured:!!(env.MKE_API_KEY||env.ROBOTICVN_API_KEY)};
    if (route === '/api/settings' && req.method === 'GET') return json({...settings,serverKeyConfigured:!!env.YANDEX_API_KEY,rememberDeviceAvailable:rememberDeviceAvailable(env)});
    if (env.REQUIRE_PASSWORD === 'true' && (!env.APP_PASSWORD || env.APP_PASSWORD.length < 16)) throw new ApiError('В секретах хостинга нужно задать APP_PASSWORD длиной от 16 символов.', 503);
    if (req.headers.get('x-app-request') !== 'digital-goods') throw new ApiError('Откройте сервис в браузере.', 403);
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) throw new ApiError('Запрос с другого сайта отклонён.', 403);
    // Passwords live only in page memory. Remembered devices use revocable opaque sessions.
    // Never log headers or request bodies.
    let password;
    try { password = decodeURIComponent(req.headers.get('x-app-password') || ''); } catch { throw new ApiError('Некорректный пароль.', 401); }
    const sessionToken = requestSession(req);
    if (sessionToken) await verifySession(env, sessionToken);
    else if (env.APP_PASSWORD && !await equalSecret(password, env.APP_PASSWORD)) throw new ApiError('Неверный пароль сервиса.', 401);
    if (route === '/api/marketing/status' && req.method === 'GET') return json(await marketingStatus(env));
    if (route === '/api/marketing/pair' && req.method === 'POST') {
      if (!(env.APP_PASSWORD?.length >= 16)) throw new ApiError('Привязка недоступна.', 503);
      const response=await marketingPair(env);
      return new Response(response.body,{status:response.status,headers:{...securityHeaders,'Content-Type':'application/json; charset=utf-8'}});
    }
    const remove=/^\/api\/marketing\/jobs\/(\d{1,16})\/delete$/.exec(route);
    if(remove&&req.method==='POST'){
      if(!(env.APP_PASSWORD?.length>=16))throw new ApiError('Удаление недоступно.',503);
      const response=await marketingDelete(env,remove[1]);
      return new Response(response.body,{status:response.status,headers:{...securityHeaders,'Content-Type':'application/json; charset=utf-8'}});
    }
    if(route.startsWith('/api/marketing/upload/')){
      if(!(env.APP_PASSWORD?.length>=16))throw new ApiError('Прямая загрузка недоступна.',503);
      const response=await marketingDirectUpload(req,env,body);
      return new Response(response.body,{status:response.status,headers:{...securityHeaders,'Content-Type':'application/json; charset=utf-8'}});
    }
    if (route === '/api/marketing/buffer/channels' && req.method === 'GET') {
      if (!(env.APP_PASSWORD?.length>=16)) throw new ApiError('Buffer недоступен.',503);
      const {configured,channels}=await bufferChannels(env,fetcher);
      return json({configured,channels:channels.map(({organizationId,...channel})=>channel)});
    }
    const bufferHistory=/^\/api\/marketing\/buffer\/history\/(\d{1,16})$/.exec(route);
    if ((bufferHistory&&req.method==='GET')||
        (req.method==='POST'&&['/api/marketing/buffer/submit','/api/marketing/automation'].includes(route))) {
      if (!(env.APP_PASSWORD?.length>=16)) throw new ApiError('Buffer недоступен.',503);
      const path=bufferHistory?'history/'+bufferHistory[1]:route.endsWith('/automation')?'automation':'submit';
      const response=await marketingBuffer(env,path,bufferHistory?undefined:await body(req));
      return new Response(response.body,{status:response.status,headers:{...securityHeaders,'Content-Type':'application/json; charset=utf-8'}});
    }
    const preview = /^\/api\/marketing\/preview\/(\d{1,16})$/.exec(route);
    if (preview && req.method === 'GET') {
      if (!env.APP_PASSWORD || env.APP_PASSWORD.length < 16) throw new ApiError('Просмотр недоступен.', 503);
      const response = await marketingPreview(env,preview[1],req.headers.get('Range'));
      return new Response(response.body,{status:response.status,headers:{...securityHeaders,...Object.fromEntries(response.headers)}});
    }
    const key = env.YANDEX_API_KEY || req.headers.get('x-market-key');
    if (!key || key.length > 2048) throw new ApiError('Введите API-ключ Маркета.', 401);
    const business = id(settings.businessId || req.headers.get('x-business-id'), 'ID кабинета');
    const campaign = id(settings.campaignId || req.headers.get('x-campaign-id'), 'ID магазина');
    async function market(path, data, mutation = false) {
      let response;
      try {
        response = await fetcher(ROOT + path, {method: data === undefined ? 'GET' : 'POST', headers: {'Api-Key': key, 'Content-Type': 'application/json', Accept: 'application/json'}, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(20000)});
      } catch { throw new ApiError(mutation ? 'Ответ Маркета не получен. Отправка могла пройти. Проверьте заказ или переписку перед повтором.' : 'Не удалось связаться с Маркетом. Попробуйте обновить.', 502, mutation); }
      let result;
      try {
        const text = await response.text();
        result = text ? JSON.parse(text) : {};
      } catch { if (!response.ok || response.status !== 200) result = {}; else if (mutation) throw new ApiError('Маркет вернул непонятный ответ. Проверьте результат перед повтором.', 502, true); else throw new ApiError('Не удалось прочитать ответ Маркета.', 502); }
      if (!response.ok || result.status === 'ERROR' || result.errors?.length) {
        const status = response.status === 200 ? 400 : response.status;
        let message = `Маркет отклонил запрос (HTTP ${status}). Проверьте данные и состояние заказа.`;
        if (status === 401) message = 'API-ключ недействителен или отозван.';
        if (status === 403) message = path.includes('/chat') ? 'Для переписки добавьте API-ключу право «Общение с покупателями».' : 'Для работы с заказами добавьте API-ключу право «Обработка заказов и учёт товаров».';
        if (status === 404) message = 'Заказ или чат не найден либо больше недоступен.';
        if (status === 420 || status === 429) message = 'Маркет ограничил запросы. Подождите немного и обновите данные.';
        if (mutation && status >= 500) message = 'Ошибка на стороне Маркета. Результат отправки неизвестен — проверьте его перед повтором.';
        if(path.endsWith('/deliverDigitalGoods')&&Array.isArray(result.errors)){
          const sensitive=[key,...(data?.items||[]).flatMap(item=>[...(item.codes||[]),item.slip])].filter(x=>typeof x==='string'&&x.length>3);
          const details=result.errors.slice(0,3).map(error=>{
            let value=String(error.message||'');
            for(const secret of sensitive)value=value.split(secret).join('[скрыто]');
            value=value.replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]+|[A-Za-z0-9_=-]{32,}/gi,'[скрыто]').replace(/[\r\n]+/g,' ').slice(0,300);
            const code=typeof error.code==='string'&&/^[A-Z_0-9.-]{1,60}$/i.test(error.code)?error.code:'';
            return [code,value].filter(Boolean).join(': ');
          }).filter(Boolean);
          if(details.length)message+=' Причина Маркета: '+details.join('; ');
        }
        throw new ApiError(message, status, mutation && status >= 500);
      }
      return result;
    }
    async function findOrder(orderId, fake=false) {
      const result = await market(`/v1/businesses/${business}/orders?limit=50`, {campaignIds: [campaign], orderIds: [id(orderId, 'Номер заказа')], fake});
      const order = result.orders?.find(x => String(x.id ?? x.orderId) === String(orderId));
      if (!order || (order.campaignId && Number(order.campaignId) !== campaign)) throw new ApiError('Заказ не найден в выбранном магазине.', 404);
      return order;
    }
    if (route === '/api/session' && req.method === 'POST') {
      if (!env.APP_PASSWORD || !await equalSecret(password, env.APP_PASSWORD)) throw new ApiError('Чтобы запомнить устройство, введите пароль сервиса.', 401);
      if (!rememberDeviceAvailable(env)) throw new ApiError('Запоминание устройства ещё не настроено на сервере.', 503);
      await market('/v2/auth/token', {});
      return json(await createSession(env));
    }
    if (route === '/api/session/logout' && req.method === 'POST') {
      await revokeSession(env, sessionToken);
      return json({ok:true});
    }
    if(route==='/api/supplier/status'&&req.method==='GET'){
      const provider=p.get('provider')||'mke';
      if(!['mke','roboticvn'].includes(provider))throw new ApiError('Неизвестный поставщик.');
      if(!(provider==='mke'?env.MKE_API_KEY:env.ROBOTICVN_API_KEY))return json({configured:false,provider});
      const account=provider==='mke'?await supplierAccount(env,fetcher):await roboticAccount(env,fetcher);
      return json({configured:true,provider,balance:account.balance,currency:account.currency,balances:account.balances||[{balance:account.balance,currency:account.currency}],checkedAt:new Date().toISOString()});
    }
    if(route==='/api/supplier/products'&&req.method==='GET'){
      const provider=p.get('provider')||'mke';
      if(!['mke','roboticvn'].includes(provider))throw new ApiError('Неизвестный поставщик.');
      if(!(provider==='mke'?env.MKE_API_KEY:env.ROBOTICVN_API_KEY))return json({configured:false,provider,products:[]});
      if(provider==='roboticvn'){
        const offset=Number(p.get('offset')||0);if(!Number.isSafeInteger(offset)||offset<0)throw new ApiError('Некорректная страница каталога.');
        const catalog=await roboticProducts(env,fetcher,{offset,limit:15});return json({configured:true,provider,...catalog});
      }
      const products=await supplierProducts(env,fetcher);return json({configured:true,provider,nextOffset:null,products:products.map(x=>({id:x.id,name:x.name_en,price:x.price_usd,currency:'USD',stock:x.stock,instant:x.instant,activationUrl:x.activation_url}))});
    }
    const store=env.DB?new Inventory(env):null;
    if(route.startsWith('/api/stock-sync/')){
      if(!store)throw new StoreError('Онлайн-хранилище не подключено.',503);
      const stockMarket=marketStocks(env,fetcher);
      if(route==='/api/stock-sync/targets'&&req.method==='GET')return json({targets:await stockMarket.targets()});
      if(route==='/api/stock-sync/status'&&req.method==='GET')return json({states:await stockStates(store)});
      if(route==='/api/stock-sync/preview'&&req.method==='POST'){
        const input=await body(req),c=(await store.categories()).find(c=>c.id===input.categoryId);
        if(!c)throw new ApiError('Сначала сохраните категорию.');
        const config=stockConfig({...c.stock_sync,...input.config});
        if(!config.target)throw new ApiError('Выберите склад для проверки.');
        if(!(await stockMarket.targets()).some(t=>t.id===config.target))throw new ApiError('Склад не найден среди доступных складов Маркета.');
        const supplier=await affordableSupplierStock(env,c,fetcher),local=Number(c.available),current=await stockMarket.read(config.target,c.offer_id),previous=(await stockStates(store))[c.id]||{};
        return json({localStock:local,supplierStock:supplier.available,supplierAvailable:supplier.stock,supplierAffordable:supplier.affordable,walletBalance:supplier.balance,walletCurrency:supplier.currency,...stockDecision(config,previous,{total:local+supplier.available,current,immediateZero:local===0&&supplier.balanceLimited&&supplier.available===0})});
      }
    }
    if(route.startsWith('/api/pool/')||route.startsWith('/api/ledger')){
      if(!store)throw new StoreError('Онлайн-хранилище ещё не подключено. См. SETUP.md.',503);
      if(route==='/api/pool/categories'&&req.method==='GET')return json({categories:await store.categories()});
      if(route==='/api/pool/categories'&&req.method==='POST'){
        const input=await body(req);
        if(input.stockSync?.enabled){
          const config=stockConfig(input.stockSync),old=input.id?(await store.categories()).find(c=>c.id===input.id):null;
          if(!old?.stock_sync.enabled||old.stock_sync.target!==config.target){if(!(await marketStocks(env,fetcher).targets()).some(t=>t.id===config.target))throw new ApiError('Выберите доступный склад Маркета.');}
        }
        return json(await store.saveCategory(input));
      }
      if(route==='/api/pool/items'&&req.method==='GET')return json(await store.list(p));
      if(route==='/api/pool/items'&&req.method==='POST')return json(await store.saveItems(await body(req)));
      if(route==='/api/pool/reveal'&&req.method==='POST')return json(await store.reveal((await body(req)).id));
      if(route==='/api/pool/edit'&&req.method==='POST')return json(await store.edit(await body(req)));
      if(route==='/api/pool/delete'&&req.method==='POST')return json(await store.remove(await body(req)));
      if(route==='/api/pool/prepare'&&req.method==='POST'){
        const input=await body(req),isTest=input.test===true,order=await findOrder(input.orderId,isTest);
        if(order.status!=='PROCESSING'||order.delivery?.type!=='DIGITAL'||!['ACTIVATION_CODE','EMAIL'].includes(order.delivery?.digitalGoods?.type))throw new ApiError('Автовыдача доступна только для цифровых кодов в обработке.',409);
        const payload=await store.prepare(order,null,isTest);
        try{validateDelivery(payload,order);}catch(e){await store.release({orderId:payload.orderId});throw e;}
        return json(payload);
      }
      if(route==='/api/pool/release'&&req.method==='POST')return json(await store.release(await body(req)));
      if(route==='/api/ledger'&&req.method==='GET')return json(await store.ledger(p));
      if(route==='/api/ledger/secrets'&&req.method==='POST')return json(await store.orderSecrets(String((await body(req)).orderId)));
      if(route==='/api/ledger/payout'&&req.method==='POST')return json(await store.payout(await body(req)));
      if(route==='/api/ledger/prepared'&&req.method==='GET')return json({delivery:await store.prepared(p.get('orderId'))});
      if(route==='/api/ledger/audit'&&req.method==='GET')return json({events:(await store.q('SELECT * FROM audit WHERE entity_id=? ORDER BY id DESC LIMIT 100',p.get('id')||'').all()).results});
      if(route==='/api/ledger/status'&&req.method==='GET'){
        const sheetsJob=await store.q("SELECT updated_at FROM jobs WHERE name='sheets_last_success'").first();
        return json({automation:enabled(env.AUTO_DELIVERY),marketKeyConfigured:!!env.YANDEX_API_KEY,sheetsConfigured:(!!env.GOOGLE_APPS_SCRIPT_URL&&!!env.SHEETS_SYNC_SECRET)||(!!env.GOOGLE_SHEET_ID&&!!env.GOOGLE_SERVICE_ACCOUNT_JSON),sheetsLastSuccess:sheetsJob?.updated_at||null,events:(await store.q("SELECT * FROM audit WHERE entity_id='automation' OR action LIKE 'auto_delivery_failed:%' ORDER BY id DESC LIMIT 20").all()).results});
      }
    }
    if (route === '/api/config' && req.method === 'GET') {
      const token = await market('/v2/auth/token', {});
      const scopes = token.result?.apiKey?.authScopes || [];
      const all = scopes.includes('ALL_METHODS');
      return json({businessId: business, campaignId: campaign, inventoryEnabled:!!store, canDeliver: all || scopes.includes('INVENTORY_AND_ORDER_PROCESSING'), canChat: all || scopes.includes('COMMUNICATION'), canReadChat: all || scopes.includes('COMMUNICATION') || scopes.includes('ALL_METHODS_READ_ONLY')});
    }
    if (['/api/orders', '/api/history'].includes(route) && req.method === 'GET') {
      const query = cursor(p, 50), filter = {campaignIds: [campaign], fake: p.get('fake') === 'true'};
      if (route === '/api/orders') filter.statuses = ['PROCESSING'];
      else if (p.get('orderId')) filter.orderIds = [id(p.get('orderId'), 'Номер заказа')];
      else {
        const from = date(p.get('from')), to = date(p.get('to'));
        const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
        if (days < 1 || days > 30) throw new ApiError('Выберите период от 1 до 30 дней включительно.');
        const exclusive = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
        filter.dates = {creationDateFrom: from, creationDateTo: exclusive};
        if (p.get('status')) {
          if (!['DELIVERED', 'CANCELLED', 'PROCESSING'].includes(p.get('status'))) throw new ApiError('Неизвестный статус.');
          filter.statuses = [p.get('status')];
        }
      }
      const data = await market(`/v1/businesses/${business}/orders?${query}`, filter);
      if(store)await store.recordOrders(data.orders||[]);
      return json({orders: (data.orders || []).filter(o => o.delivery?.type === 'DIGITAL'), nextPageToken: data.paging?.nextPageToken || null});
    }
    if (route === '/api/buyer' && req.method === 'GET') {
      const order = await findOrder(p.get('orderId'));
      if (!['PROCESSING', 'DELIVERY', 'PICKUP'].includes(order.status)) return json({buyer: null, unavailable: 'Маркет не раскрывает данные покупателя для завершённого заказа.'});
      const data = await market(`/v2/campaigns/${campaign}/orders/${id(p.get('orderId'))}/buyer`);
      return json({buyer: data.result});
    }
    if (route === '/api/deliver' && req.method === 'POST') {
      const input = await body(req);
      const savedOrder=store?await store.q('SELECT fake FROM orders WHERE id=?',String(input.orderId)).first():null;
      const isTest=input.test===true||savedOrder?.fake===1;
      const order = await findOrder(input.orderId,isTest);
      if(env.POOL_REQUIRED==='true'&&!store)throw new StoreError('Подключите базу данных перед выдачей.',503);
      let payload=input;
      if(store){
        let prepared=await store.prepared(input.orderId);
        if(prepared&&input.items){
          if(prepared.state!=='rejected')throw new StoreError('У заказа уже есть сохранённая выдача. Откройте её в разделе «Учёт заказов».',409);
          validateDelivery(input,order);await store.replaceRejected(input);prepared=await store.prepared(input.orderId);
        }
        if(!prepared){validateDelivery(input,order);await store.prepare(order,input.items,isTest);prepared=await store.prepared(input.orderId);}
        payload=prepared.payload;
      }
      const items = validateDelivery(payload, order);
      if(store)await store.claim(input.orderId);
      try{
        await market(`/v2/campaigns/${campaign}/orders/${id(input.orderId)}/deliverDigitalGoods`, {items}, true);
      }catch(e){
        if(store)await store.outcome(input.orderId,e.uncertain?'uncertain':'rejected');
        if(store)await store.audit(String(input.orderId),`delivery_error:${e.message}`);
        throw e;
      }
      if(store){
        try{await store.outcome(input.orderId,'accepted');}
        catch{throw new ApiError('Маркет принял данные, но запись результата не подтверждена. Не повторяйте выдачу; дождитесь сверки статуса.',502,true);}
      }
      return json({ok: true, message: 'Маркет принял ключи. Дождитесь статуса «Доставлен» в истории — он обновится не сразу.'});
    }
    if (route === '/api/chats' && req.method === 'GET') {
      const filter = {};
      if (p.get('orderId')) filter.contexts = [{type: 'ORDER', id: id(p.get('orderId'), 'Номер заказа')}];
      if (p.get('waiting') === 'true') filter.statuses = ['WAITING_FOR_PARTNER', 'NEW'];
      const data = await market(`/v2/businesses/${business}/chats?${cursor(p, 20)}`, filter);
      return json({chats: data.result?.chats || [], nextPageToken: data.result?.paging?.nextPageToken || null});
    }
    if (route === '/api/chat' && req.method === 'GET') {
      const chatId = id(p.get('chatId'), 'Номер чата');
      const query = cursor(p, 100); query.set('chatId', chatId);
      const [info, history] = await Promise.all([market(`/v2/businesses/${business}/chat?chatId=${chatId}`), market(`/v2/businesses/${business}/chats/history?${query}`, {})]);
      return json({chat: info.result, messages: history.result?.messages || [], nextPageToken: history.result?.paging?.nextPageToken || null});
    }
    if (route === '/api/message' && req.method === 'POST') {
      const input = await body(req), chatId = id(input?.chatId, 'Номер чата');
      const message = typeof input.message === 'string' ? input.message.trim() : '';
      if (!message || message.length > 4096) throw new ApiError('Напишите сообщение длиной от 1 до 4096 символов.');
      const info = await market(`/v2/businesses/${business}/chat?chatId=${chatId}`);
      if (info.result?.status === 'FINISHED') throw new ApiError('Чат завершён. Отправка недоступна.', 409);
      await market(`/v2/businesses/${business}/chats/message?chatId=${chatId}`, {message}, true);
      return json({ok: true});
    }
    throw new ApiError('Метод не найден.', 404);
  } catch (error) {
    const known=error instanceof BufferError||error instanceof ApiError||error instanceof StoreError||error instanceof SupplierError||error instanceof SessionError||error instanceof StockError;
    return json({error:known?error.message:'Не удалось обработать запрос.', uncertain: !!error.uncertain},known?error.status:500);
  }
}
