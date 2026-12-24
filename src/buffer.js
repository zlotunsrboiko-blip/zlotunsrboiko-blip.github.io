import {marketingPreview} from './marketing.js';

export class BufferError extends Error {
  constructor(message,status=400,uncertain=false){super(message);this.status=status;this.uncertain=uncertain;}
}
const API='https://api.buffer.com', UPLOAD='https://uploads.buffer.com/uploads';
const services=new Set(['instagram','tiktok','youtube']);
const allowedId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(id);
function key(env){if(!env.BUFFER_API_KEY)throw new BufferError('Buffer ещё не настроен.',503);return env.BUFFER_API_KEY;}
function clean(message,token){return typeof message==='string'?message.split(token).join('[скрыто]').slice(0,350):'';}
async function call(env,fetcher,url,options,mutation=false){
  const token=key(env);
  let response;
  try { response=await fetcher.call(globalThis,url,{...options,redirect:'manual',headers:{...options.headers,Authorization:'Bearer '+token},signal:AbortSignal.timeout(60000)}); }
  catch(error){const m=String(error?.message||'');const reason=/illegal invocation/i.test(m)?'вызов fetch':/timeout|abort/i.test(m)?'тайм-аут':/dns|resolve/i.test(m)?'DNS':/network|connect|fetch failed/i.test(m)?'сеть':/not a function/i.test(m)?'несовместимость среды':'сбой подключения';throw new BufferError(mutation?'Нет подтверждения от Buffer. Проверьте очередь перед повтором.':'Не удалось связаться с Buffer ('+reason+').',502,mutation);}
  if(response.status>=300&&response.status<400)throw new BufferError('Buffer перенаправил запрос (HTTP '+response.status+').',502,mutation);
  let result;try{result=await response.json();}catch{throw new BufferError('Buffer вернул непонятный ответ. Проверьте кабинет.',502,mutation);}
  if(!response.ok||result.errors?.length){
    const detail=clean(result.errors?.[0]?.message||result.message||result.error,token);
    throw new BufferError('Buffer: '+(detail||('HTTP '+response.status)),response.status===429?429:502,mutation&&response.status>=500);
  }
  return result;
}
async function graph(env,fetcher,query,variables={},mutation=false){
  const result=await call(env,fetcher,API,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query,variables})},mutation);
  if(!result.data)throw new BufferError('Buffer не вернул данные.',502,mutation);
  return result.data;
}
export async function bufferChannels(env,fetcher=fetch){
  if(!env.BUFFER_API_KEY)return {configured:false,channels:[]};
  const data=await graph(env,fetcher,'query { account { organizations { id } } }');
  const organizations=data.account?.organizations;
  if(!Array.isArray(organizations))throw new BufferError('Buffer не вернул организации.',502);
  const channels=[];
  for(const {id} of organizations){
    if(!allowedId(id))continue;
    const result=await graph(env,fetcher,'query { channels(input:{organizationId:'+JSON.stringify(id)+'}) { id name service isDisconnected isLocked isQueuePaused timezone } }');
    if(!Array.isArray(result.channels))throw new BufferError('Buffer не вернул каналы.',502);
    for(const c of result.channels)if(allowedId(c.id)&&services.has(String(c.service).toLowerCase()))channels.push({id:c.id,name:c.name,service:String(c.service).toLowerCase(),organizationId:id,disconnected:!!c.isDisconnected,locked:!!c.isLocked,paused:!!c.isQueuePaused,timezone:c.timezone,reminder:!!c.metadata?.defaultToReminders});
  }
  return {configured:true,channels};
}
export function buildPost(input,channel,assetId){
  const text=typeof input.text==='string'?input.text.trim():'';
  const saveToDraft=input.mode==='draft';
  const post={text,channelId:channel.id,schedulingType:channel.reminder?'notification':'automatic',mode:'addToQueue',saveToDraft,assets:[{video:{id:assetId}}]};
  if(channel.service==='instagram')post.metadata={instagram:{type:'reel',shouldShareToFeed:true,isAiGenerated:!!input.ai}};
  if(channel.service==='tiktok')post.metadata={tiktok:{isBrandOrganic:!!input.promotional,isAiGenerated:!!input.ai}};
  if(channel.service==='youtube')post.metadata={youtube:{title:input.title.trim(),categoryId:'24',type:'short',isAiGenerated:!!input.ai}};
  return post;
}
// Private preview is read through the existing authenticated server interface, never a public media URL.
export async function bufferSubmit(input,env,fetcher=fetch,preview=marketingPreview){
  key(env);
  if(!input||!/^\d{1,16}$/.test(String(input.jobId))||!Array.isArray(input.channelIds)||!input.channelIds.length||input.channelIds.length>3||input.channelIds.some(c=>!allowedId(c))||new Set(input.channelIds).size!==input.channelIds.length)throw new BufferError('Выберите готовое видео и каналы.');
  if(!['draft','queue'].includes(input.mode)||input.confirmed!==true)throw new BufferError('Подтвердите выбранное действие.');
  if(typeof input.text!=='string'||input.text.length>2000)throw new BufferError('Описание должно быть не длиннее 2000 символов.');
  const available=(await bufferChannels(env,fetcher)).channels;
  const channels=input.channelIds.map(id=>available.find(c=>c.id===id&&!c.disconnected&&!c.locked));
  if(channels.some(c=>!c))throw new BufferError('Один из выбранных каналов недоступен. Обновите список.',409);
  if(channels.some(c=>c.service==='youtube')&&(typeof input.title!=='string'||!input.title.trim()||input.title.length>100))throw new BufferError('Для YouTube укажите заголовок до 100 символов.');
  if(input.mode==='queue'&&channels.some(c=>c.paused))throw new BufferError('Один из каналов поставлен на паузу в Buffer.',409);
  const video=await preview(env,String(input.jobId));
  if(!video.ok||!video.body||!/^video\/mp4/i.test(video.headers.get('Content-Type')||''))throw new BufferError('Готовое видео не найдено.',404);
  const size=Number(video.headers.get('Content-Length'));
  if(!Number.isSafeInteger(size)||size<=0||size>32*1024*1024)throw new BufferError('Размер видео не поддерживается текущим обработчиком.',413);
  const bytes=await video.arrayBuffer();
  if(bytes.byteLength!==size)throw new BufferError('Размер видео не совпадает. Повторите после проверки.',502);
  const assets=new Map(),results=[];
  for(const c of channels){
    try{
      let asset=assets.get(c.organizationId);
      if(!asset){
        const meta='filename '+btoa('clip-'+input.jobId+'.mp4')+',organizationId '+btoa(c.organizationId);
        asset=await call(env,fetcher,UPLOAD,{method:'POST',headers:{'Tus-Resumable':'1.0.0','Content-Type':'application/offset+octet-stream','Upload-Length':String(size),'Upload-Metadata':meta},body:bytes});
        if(asset.status!=='ready'||!allowedId(asset.id))throw new BufferError('Buffer не подтвердил готовность файла.',502);
        assets.set(c.organizationId,asset);
      }
      const result=await graph(env,fetcher,'mutation CreatePost($input: CreatePostInput!){ createPost(input:$input){ ... on PostActionSuccess { post { id status dueAt } } ... on MutationError { message } } }',{input:buildPost(input,c,asset.id)},true);
      const post=result.createPost?.post;
      if(!post?.id)throw new BufferError('Buffer: '+(clean(result.createPost?.message,key(env))||'не принял публикацию.'),422);
      results.push({channelId:c.id,channel:c.name,service:c.service,ok:true,postId:post.id,status:post.status,dueAt:post.dueAt});
    }catch(error){results.push({channelId:c.id,channel:c.name,service:c.service,ok:false,error:error instanceof BufferError?error.message:'Не удалось обработать канал.',uncertain:!!error.uncertain});}
  }
  return {results};
}
