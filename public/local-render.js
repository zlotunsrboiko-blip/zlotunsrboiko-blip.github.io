import { FFmpeg } from './vendor/ffmpeg/index.js';
import {savedAdvert,rememberAdvert,forgetAdvert} from './local-render-store.js?v=13';
const $=id=>document.getElementById(id);
const source=$('source'),advert=$('advert'),start=$('start'),cancel=$('cancel'),status=$('status'),progress=$('progress'),preview=$('preview'),download=$('download'),result=$('result');
const coreURL=new URL('./vendor/ffmpeg/ffmpeg-core.js',import.meta.url).href;
const wasmCDN='https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm/ffmpeg-core.wasm';
const wasmSHA='835a6df221f059011db44c2d3a77bdfc3028518e505e9deb05c380ccc6fd5996';
const MB=n=>(n/1e6).toLocaleString('ru-RU',{maximumFractionDigits:1})+' МБ';
let ff=null,runId=0,outURL,abort,wasmBytes,stored=null,storageReady=false;
const choice=$('advert-choice'),picker=$('advert-picker'),remember=$('remember-ad'),forget=$('forget-ad'),storageInfo=$('ad-storage');
const chosenAdvert=()=>choice.value==='saved'?stored?.file:advert.files[0];
function message(text,p,error=false){status.textContent=text;status.classList.toggle('error',error);if(p!=null)progress.value=p;}
function update(){const src=source.files[0],ad=chosenAdvert();$('source-meta').textContent=src?src.name+' · '+MB(src.size):'MP4 или MOV';$('advert-meta').textContent=ad?ad.name+' · '+MB(ad.size):'Выберите рекламную вставку';choice.options[0].disabled=!stored;picker.hidden=choice.value==='saved';remember.parentElement.hidden=choice.value==='saved';forget.hidden=!stored;choice.disabled=!!ff||!storageReady;forget.disabled=!!ff;start.disabled=!!ff||!storageReady||!src||!ad;if(!ff&&result.hidden&&progress.value===0&&!status.classList.contains('error')&&status.textContent!=='Сборка остановлена.')status.textContent=src&&ad?'Можно начинать сборку.':ad?'Выберите основной ролик.':src?'Выберите рекламную вставку.':'Выберите основной ролик и рекламную вставку.';}
source.addEventListener('change',update);advert.addEventListener('change',update);choice.addEventListener('change',update);
forget.addEventListener('click',async()=>{if(ff||!stored||!confirm("Удалить копию «"+stored.file.name+"» только из этого браузера? Вставка на сервере останется."))return;try{await forgetAdvert();stored=null;choice.value='file';storageInfo.textContent='Сохранённая вставка удалена с устройства.';update();}catch{storageInfo.textContent='Не удалось удалить локальную копию.';}});
async function initAdvert(){try{stored=await savedAdvert();choice.value=stored?'saved':'file';storageInfo.textContent=stored?(stored.origin==='upload'?'Последняя загруженная вставка на этом устройстве. Серверный статус не влияет на ручную сборку.':'Сохранено только в этом браузере.'):'Первый раз выберите нужную вставку; дальше она будет подставляться автоматически.';}catch{choice.value='file';storageInfo.textContent='Локальное хранилище недоступно; можно указать файл вручную.';}finally{storageReady=true;update();}}
function stop(){if(!ff)return;runId++;abort?.abort();ff.terminate();ff=null;cancel.disabled=true;source.disabled=advert.disabled=$('resolution').disabled=remember.disabled=false;message('Сборка остановлена.',0);update();}
cancel.addEventListener('click',stop);
async function getWasm(signal){
 if(!wasmBytes){const r=await fetch(wasmCDN,{credentials:'omit',signal});if(!r.ok)throw Error('Не удалось скачать модуль обработки. Проверьте интернет и повторите.');
 const b=await r.arrayBuffer(),sum=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),v=>v.toString(16).padStart(2,'0')).join('');if(sum!==wasmSHA)throw Error('Не прошла проверка целостности модуля FFmpeg.');wasmBytes=b;}
 return URL.createObjectURL(new Blob([wasmBytes],{type:'application/wasm'}));
}
function safeFile(f,name){return new File([f],name,{type:f.type});}
const duration=meta=>Number(meta?.format?.duration);
async function inspect(engine,path,out){
 const code=await engine.ffprobe(['-v','error','-show_entries','format=duration:stream=codec_type,width,height','-of','json','-o',out,path]);
 if(code!==0)throw Error('Файл не удалось прочитать. Проверьте формат MP4/MOV.');
 const meta=JSON.parse(await engine.readFile(out,'utf8')),v=meta.streams?.find(s=>s.codec_type==='video');
 if(!v||!(v.width*v.height<=4096*2160)||!Number.isFinite(duration(meta))||duration(meta)<=0)throw Error('Файл не является поддерживаемым видео.');
 return meta;
}
const fmt=n=>n.toFixed(5);
async function encode(engine,args){if(await engine.exec(['-hide_banner','-loglevel','error','-y',...args])!==0)throw Error('Ошибка кодирования видео. Попробуйте меньшее разрешение или проверьте исходники.');}
async function compose(engine,src,ad,w){
 const sh=Math.round(w*16/9/2)*2, aw=Math.round(w*570/720/2)*2, ah=Math.round(sh*890/1280/2)*2;
 const norm=`scale=${w}:${sh}:force_original_aspect_ratio=decrease,pad=${w}:${sh}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30`;
 const s=await inspect(engine,src,'source.json'),a=await inspect(engine,ad,'ad.json'),len=duration(s),adLen=duration(a),split=len/2;
 const audio=m=>m.streams?.some(x=>x.codec_type==='audio');
 const codec=['-c:v','libx264','-preset','veryfast','-crf','23','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-ar','48000','-ac','2','-movflags','+faststart'];
 const encodePart=async(path,meta,ss,secs,out)=>{
  const args=['-ss',fmt(ss),'-i',path];if(!audio(meta))args.push('-f','lavfi','-i','anullsrc=r=48000:cl=stereo');
  args.push('-t',fmt(secs),'-map','0:v:0','-map',audio(meta)?'0:a:0':'1:a:0','-vf',norm,'-af','aresample=48000,apad',...codec,out);
  await encode(engine,args);
 };
 message('Подготавливаем первую половину…',15);await encodePart(src,s,0,split,'first.mp4');
 message('Готовим стоп-кадр…',36);
 await encode(engine,['-ss',fmt(Math.max(0,split-1/30)),'-i',src,'-frames:v','1','-vf',norm.replace(',fps=30','')+',gblur=sigma=12,eq=brightness=-0.16','-threads','1','frame.png']);
 message('Накладываем рекламную вставку…',42);
 const args=['-loop','1','-framerate','30','-i','frame.png','-i',ad];if(!audio(a))args.push('-f','lavfi','-i','anullsrc=r=48000:cl=stereo');
 args.push('-t',fmt(adLen),'-filter_complex_threads','1','-filter_complex',`[0:v]format=yuv420p[bg];[1:v]scale=${aw}:${ah}:force_original_aspect_ratio=decrease,format=rgba[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto,fps=30,format=yuv420p[v]`,'-map','[v]','-map',audio(a)?'1:a:0':'2:a:0','-af','aresample=48000,apad',...codec,'middle.mp4');
 await encode(engine,args);
 message('Готовим вторую половину…',68);await encodePart(src,s,split,len-split,'last.mp4');
 message('Сохраняем итоговый MP4…',90);await engine.writeFile('list.txt',new TextEncoder().encode("file 'first.mp4'\nfile 'middle.mp4'\nfile 'last.mp4'\n"));
 await encode(engine,['-f','concat','-safe','0','-i','list.txt','-c','copy','-movflags','+faststart','out.mp4']);
 const checked=await inspect(engine,'out.mp4','out.json');if(Math.abs(duration(checked)-(len+adLen))>0.5)throw Error('Итоговая длительность не совпала. Попробуйте повторить сборку.');
 return {bytes:await engine.readFile('out.mp4'),duration:duration(checked)};
}
start.addEventListener('click',async()=>{
 if(ff||!source.files[0]||!chosenAdvert())return;
 const src=source.files[0],ad=chosenAdvert(),w=Number($('resolution').value),save=choice.value==='file'&&remember.checked;
 const id=++runId,engine=ff=new FFmpeg();abort=new AbortController();let wasmURL;
 source.disabled=advert.disabled=$('resolution').disabled=choice.disabled=forget.disabled=remember.disabled=true;start.disabled=true;cancel.disabled=false;result.hidden=true;
 if(outURL){URL.revokeObjectURL(outURL);outURL=null;preview.removeAttribute('src');}
 try{
  message('Загружаем движок обработки (первый запуск)…',2);
  wasmURL=await getWasm(abort.signal);if(id!==runId)return;
  await engine.load({coreURL,wasmURL,threads:1});if(id!==runId)return;
  await engine.createDir('/inputs');
  // WORKERFS reads the local files on demand instead of duplicating a large MOV in memory.
  try {const mounted=await engine.mount('WORKERFS',{files:[safeFile(src,'source.mov'),safeFile(ad,'ad.mov')]},'/inputs');if(!mounted)throw Error('mount unavailable');}
  catch {await engine.writeFile('/inputs/source.mov',new Uint8Array(await src.arrayBuffer()));await engine.writeFile('/inputs/ad.mov',new Uint8Array(await ad.arrayBuffer()));}
  const out=await compose(engine,'/inputs/source.mov','/inputs/ad.mov',w);if(id!==runId)return;
  // No network access to the user's files; only local Blob download.
  const blob=new Blob([out.bytes],{type:'video/mp4'});outURL=URL.createObjectURL(blob);preview.src=outURL;download.href=outURL;
  $('result-meta').textContent=out.duration.toFixed(1)+' сек · '+MB(blob.size)+' · Вставка: '+ad.name;result.hidden=false;message('Готово. Можно посмотреть или скачать.',100);
  if(save){try{await rememberAdvert(ad);if(id!==runId)return;stored={file:ad,origin:'manual'};choice.value='saved';advert.value='';storageInfo.textContent='Вставка сохранена для следующих сборок.';}catch{storageInfo.textContent='Видео готово, но не удалось запомнить вставку: хранилище браузера недоступно или заполнено.';}}
 }catch(e){if(id===runId)message(e?.message||'Сборка не завершилась.',null,true);}
 finally{if(wasmURL)URL.revokeObjectURL(wasmURL);if(id===runId){engine.terminate();ff=null;cancel.disabled=true;source.disabled=advert.disabled=$('resolution').disabled=remember.disabled=false;update();}}
});
window.addEventListener('pagehide',()=>{if(ff)ff.terminate();if(outURL)URL.revokeObjectURL(outURL);});
update();initAdvert();
