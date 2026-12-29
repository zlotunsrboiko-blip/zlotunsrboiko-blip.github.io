export {VideoQueue} from './video-queue.js';
import {videoWebhook, videoRenderer, videoTelegramPoll, checkVideoHealth} from './marketing.js';
import {handleApi, securityHeaders, equalSecret, body, ApiError} from './api.js';
import {runAutomation} from './automation.js';
import {runStockSync} from './stock-sync.js';
export default {
  async scheduled(event,env,ctx){
    ctx.waitUntil(checkVideoHealth(env).catch(()=>console.warn('Video health check unavailable')));
    ctx.waitUntil((async()=>{await runAutomation({...env,REQUIRE_PASSWORD:'true'});await runStockSync(env);})());
  },
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/internal/telegram-poll/')) {
      try { return await videoTelegramPoll(request,env,equalSecret,body); }
      catch(error){return new Response(null,{status:error instanceof ApiError?error.status:503,headers:{'Cache-Control':'no-store'}});}
    }
    if (path.startsWith('/internal/video-renderer/')) {
      try { return await videoRenderer(request, env, equalSecret); }
      catch { return new Response(null,{status:503,headers:{'Cache-Control':'no-store'}}); }
    }
    if (path === '/webhooks/marketing/telegram') {
      try { return await videoWebhook(request, env, equalSecret, body); }
      catch (error) { return new Response(null, {status:error instanceof ApiError ? error.status : 503}); }
    }
    if (path.startsWith('/api/')) {
      const origin = request.headers.get('Origin');
      const crossOrigin = origin && origin !== new URL(request.url).origin;
      if (crossOrigin && origin !== env.GITHUB_PAGES_ORIGIN) return new Response('Origin not allowed', {status:403});
      const cors = crossOrigin ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization, X-App-Request, X-Market-Key, X-Business-Id, X-Campaign-Id, X-App-Password, Range','Access-Control-Expose-Headers':'Accept-Ranges, Content-Range'} : {};
      if (request.method === 'OPTIONS') return new Response(null, {status:204,headers:cors});
      // Exact trusted Pages origin was checked above; API guard then checks the request marker.
      const headers = new Headers(request.headers);
      if (crossOrigin) headers.delete('Origin');
      const trusted = new Request(request, {headers});
      const result = await handleApi(trusted, {...env, REQUIRE_PASSWORD:'true'});
      const response = new Response(result.body, result);
      for (const [key,value] of Object.entries(cors)) response.headers.set(key,value);
      return response;
    }
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    for (const [key, value] of Object.entries(securityHeaders)) response.headers.set(key, value);
    if(path==='/local-render.html'||path.startsWith('/vendor/ffmpeg/'))response.headers.set('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; connect-src 'self' https://cdn.jsdelivr.net blob:; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'");
    return response;
  }
};

