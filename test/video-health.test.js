import test from 'node:test';
import assert from 'node:assert/strict';
import {videoWarnings,VideoQueue} from '../src/video-queue.js';
import {checkVideoHealth} from '../src/marketing.js';

const quota=available=>({capacity:100000000,available:available*1000000});
test('storage alerts fire once per threshold crossing, independently',()=>{
  assert.equal(videoWarnings(0,quota(21),null).flags,0);
  const a=videoWarnings(0,quota(20),quota(21));
  assert.equal(a.flags,2);
  assert.match(a.lines[0],/Загрузки.*80%/);
  const b=videoWarnings(0,quota(22),quota(1),a.flags);
  assert.equal(b.flags,6);
  assert.match(b.lines[0],/Готовые видео.*99%/);
  assert.equal(videoWarnings(0,quota(20),quota(0),b.flags).lines.length,0);
  assert.equal(videoWarnings(0,quota(26),quota(27),b.flags).flags,0);
});
test('wait five minutes, report one outage and one recovery',()=>{
  assert.equal(videoWarnings(299999,null,null).flags,0);
  const a=videoWarnings(300000,null,null);
  assert.equal(a.flags,1);
  assert.equal(videoWarnings(500000,null,null,a.flags).lines.length,0);
  assert.equal(videoWarnings(61000,null,null,a.flags).flags,1);
  assert.match(videoWarnings(10000,null,null,a.flags).lines[0],/снова доступен/);
});
test('monitor only checks the active owner and never retries an uncertain message',async()=>{
  let state,count=0,enabled=false;
  const q={
    buffer:{config:()=>({owner:'42',version:'a',sinceMs:Date.now()-400000}),active:()=>enabled},
    directAvailable:()=>false,previewQuota:()=>null,
    sql(query,version,flags){
      if(query.startsWith('SELECT lastSeen'))return [];
      if(query.startsWith('SELECT version'))return state?[state]:[];
      if(!query.startsWith('INSERT OR REPLACE INTO video_health'))throw Error('Unexpected SQL');
      state={version,flags};
    },
    telegram:async(method,body)=>{
      if(method==='sendMessage'&&body.chat_id==='42')count++;
      throw Error('timeout');
    }
  };
  const run=()=>VideoQueue.prototype.monitorVideo.call(q);
  await run();
  assert.equal(count,0);
  enabled=true;
  await Promise.all([run(),run()]);
  assert.equal(count,1);
  assert.equal(state.flags,1);
});
test('unconfigured or unrelated environments do not send checks',async()=>{
  await checkVideoHealth({});
  await checkVideoHealth({VIDEO_RENDERER_MODE:'pull',VIDEO_TELEGRAM_MODE:'poll'});
});
