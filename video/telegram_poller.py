"""Private temporary Telegram bridge; bot token is read from mode-0600 file only."""
import argparse
import base64
import hashlib
import shutil
import hmac
import json
import os
import pathlib
import re
import stat
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from pull_renderer import Client, NoRedirect, LIMIT

DOMAIN = b'ZlotunVideoStudio/telegram-poll/v1'
WEBHOOK_DOMAIN=b'ZlotunVideoStudio/telegram-webhook/v1'
RECOVERY_DOMAIN='ZlotunVideoStudio/renderer-recovery/v2'
WEBHOOK_URL='https://digital-goods-service.zlotunsr-boiko.workers.dev/webhooks/marketing/telegram'
BOT_NAME = 'zlotunvideostudiobot'
TOKEN_PATTERN = re.compile(r'[1-9]\d{5,16}:[\w-]{25,256}', re.ASCII)


def read_secret(path):
    if not path:raise ValueError('Private credential required')
    if pathlib.Path(path).is_symlink():raise ValueError('Secret file cannot be symlink')
    fd = os.open(path, os.O_RDONLY | getattr(os,'O_NOFOLLOW',0))
    with os.fdopen(fd, 'r') as f:
        mode = os.fstat(f.fileno()).st_mode
        if not stat.S_ISREG(mode) or (os.name!='nt' and mode & 0o077):
            raise ValueError('Secret file must be regular and private (0600)')
        value = f.read(1024).strip()
    if not value:
        raise ValueError('Empty secret')
    return value


def private_write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os,'O_NOFOLLOW',0), 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


class HttpClient:
    def __init__(self):
        self.opener=urllib.request.build_opener(NoRedirect())
        self.opener.addheaders=[('User-agent','ZlotunVideoRenderer/1.0')]

    def request(self,url,*,auth=None,payload=None,method='POST',limit=524288,timeout=40):
        headers={}
        if auth: headers['Authorization']='Bearer '+auth
        if payload is not None: headers['Content-Type']='application/json'
        data=json.dumps(payload,ensure_ascii=False).encode() if payload is not None else (b'' if method=='POST' else None)
        req=urllib.request.Request(url,data=data,headers=headers,method=method)
        deadline=time.monotonic()+timeout
        with self.opener.open(req,timeout=timeout) as response:
            value=bytearray()
            while len(value)<=limit:
                if time.monotonic()>deadline:raise TimeoutError('Network response exceeded deadline')
                part=response.read(min(65536,limit+1-len(value)))
                if not part:break
                value.extend(part)
            if len(value)>limit:raise ValueError('Response limit exceeded')
            return response.status,bytes(value)


class TelegramAPI:
    def __init__(self, token, http=None):
        if not TOKEN_PATTERN.fullmatch(token):raise ValueError('Invalid bot token format')
        self.token=token
        self.http=http or HttpClient()
        self.base='https://api.telegram.org/bot'+token+'/'

    def rpc(self,method,payload=None):
        code,raw=self.http.request(self.base+method,payload=payload or {})
        result=json.loads(raw)
        if code!=200 or not result.get('ok'):raise ValueError('Telegram operation failed')
        return result['result']

    def verify_identity(self):
        me=self.rpc('getMe')
        if not me.get('is_bot') or str(me.get('username','')).lower()!=BOT_NAME:
            raise ValueError('Token belongs to another bot')
        print('Telegram getMe verified: @ZlotunVideoStudioBot',flush=True)

    def verify(self,clear_webhook=False):
        self.verify_identity()
        info=self.rpc('getWebhookInfo')
        if info.get('url'):
            if not clear_webhook:raise ValueError('Existing webhook, explicit approval required')
            self.rpc('deleteWebhook',{'drop_pending_updates':False})
            if self.rpc('getWebhookInfo').get('url'):raise ValueError('Webhook not cleared')
        print('Telegram polling available (webhook inactive)',flush=True)

    def download(self,file_id):
        if not re.fullmatch(r'[\w-]{1,512}',file_id,flags=re.ASCII):
            raise ValueError('Invalid file reference')
        info=self.rpc('getFile',{'file_id':file_id})
        size=info.get('file_size')
        path=info.get('file_path','')
        if not isinstance(size,int) or not 1<=size<=LIMIT or not re.fullmatch(r'[\w-]+/[\w-]+\.[\w]+',path,flags=re.ASCII):
            raise ValueError('Telegram file outside limits')
        status,data=self.http.request('https://api.telegram.org/file/bot'+self.token+'/'+path,method='GET',limit=LIMIT,timeout=90)
        if status != 200 or len(data)!=size:raise ValueError('Telegram file download incomplete')
        return data


class PollBridge:
    def __init__(self,worker,telegram,http=None):
        self.base=worker.rstrip('/')+'/internal/telegram-poll'
        self.telegram=telegram
        self.auth=hmac.new(telegram.token.encode(),DOMAIN,hashlib.sha256).hexdigest()
        self.http=http or HttpClient()
        self.offset=0
        self.last_heartbeat=0

    def request(self,path,payload=None,method='POST'):
        return self.http.request(self.base+path,auth=self.auth,payload=payload,method=method)

    def ready(self):
        status,_=self.request('/ready')
        if status!=204:raise ValueError('Worker bridge not ready')

    def register_webhook(self):
        self.telegram.verify_identity()
        info=self.telegram.rpc('getWebhookInfo')
        if info.get('url') not in ('',None,WEBHOOK_URL):
            raise ValueError('Unrelated webhook; stop')
        status,_=self.request('/prepare-webhook')
        if status!=204:raise ValueError('Worker pending webhook not confirmed')
        try:
            print('Telegram setWebhook: requesting official HTTPS callback',flush=True)
            secret=hmac.new(self.telegram.token.encode(),WEBHOOK_DOMAIN,hashlib.sha256).hexdigest()
            self.telegram.rpc('setWebhook',{'url':WEBHOOK_URL,'secret_token':secret,'allowed_updates':['message'],
                'max_connections':1,'drop_pending_updates':False})
            info=self.telegram.rpc('getWebhookInfo')
            if info.get('url')!=WEBHOOK_URL:raise ValueError('Telegram webhook mismatch')
            status,_=self.request('/confirm-webhook')
            if status!=204:raise ValueError('Worker webhook confirmation failed')
            print('Official Telegram webhook registered and verified by getWebhookInfo',flush=True)
        except (OSError,ValueError,KeyError,urllib.error.URLError):
            # Restore polling only after Telegram confirms the expected webhook is inactive.
            try:
                info=self.telegram.rpc('getWebhookInfo')
                if info.get('url')==WEBHOOK_URL:
                    self.telegram.rpc('deleteWebhook',{'drop_pending_updates':False})
                if not self.telegram.rpc('getWebhookInfo').get('url'):
                    status,_=self.request('/restore-poll')
                    if status==204:print('Webhook unavailable; verified fallback restored',flush=True)
            except (OSError,ValueError,KeyError,urllib.error.URLError):
                print('Webhook status uncertain; do not start a parallel poller',flush=True)
            raise

    def forward(self,update):
        status,body=self.request('/updates',update)
        if status==204:return
        if status!=200:raise ValueError('Worker did not acknowledge update')
        reply=json.loads(body)
        msg=update.get('message',{})
        owner=msg.get('from',{}).get('id')
        # Never route a reply to an unrelated chat even if a server response is malformed.
        if (reply.get('method')!='sendMessage' or msg.get('chat',{}).get('type')!='private' or
            owner!=msg.get('chat',{}).get('id') or str(reply.get('chat_id'))!=str(owner)):
            raise ValueError('Invalid reply destination')
        safe={'chat_id':owner,'text':str(reply['text'])[:4096]}
        if isinstance(reply.get('reply_markup'),dict):
            safe['reply_markup']=reply['reply_markup']
        self.telegram.rpc('sendMessage',safe)

    def notifications(self):
        status,body=self.request('/notifications',method='GET')
        if status!=200:raise ValueError('Worker notifications unavailable')
        known={}
        for row in json.loads(body):
            id,owner,text=row.get('id'),row.get('owner'),row.get('text')
            key=row.get('statusKey')
            if not isinstance(id,int) or id<=0 or not re.fullmatch(r'[1-9]\d{0,15}',str(owner)) or not isinstance(text,str):
                raise ValueError('Invalid notification')
            if key is not None and not re.fullmatch(r'(?:job|g):[0-9]{1,32}',str(key)):raise ValueError('Invalid status key')
            route=(str(owner),key)
            message_id=known.get(route,row.get('messageId')) if key else None
            if message_id is not None and (not isinstance(message_id,int) or message_id<=0):raise ValueError('Invalid status message ID')
            if key and message_id:
                try:
                    self.telegram.rpc('editMessageText',{'chat_id':owner,'message_id':message_id,'text':text[:4096]})
                except urllib.error.HTTPError as error:
                    if error.code!=400:raise
                    try:description=str(json.loads(error.read(4096)).get('description','')).lower()
                    except Exception:raise error
                    if 'message is not modified' not in description:
                        if not any(flag in description for flag in ('message to edit not found','message can\'t be edited','message cannot be edited')):
                            raise error
                        message_id=None
            if not key or not message_id:
                sent=self.telegram.rpc('sendMessage',{'chat_id':owner,'text':text[:4096]})
                if key:
                    message_id=sent.get('message_id') if isinstance(sent,dict) else None
                    if not isinstance(message_id,int) or message_id<=0:raise ValueError('Telegram status ID unavailable')
            if key:known[route]=message_id
            status,_=self.request('/notifications/'+str(id)+'/ack',{'messageId':message_id} if key else None)
            if status!=204:raise ValueError('Notification not acknowledged')

    def iterate(self):
        if time.monotonic()-self.last_heartbeat>30:
            self.ready()
            self.last_heartbeat=time.monotonic()
        self.notifications()
        updates=self.telegram.rpc('getUpdates',{'offset':self.offset,'timeout':5,'limit':20,'allowed_updates':['message']})
        for update in updates:
            number=update.get('update_id')
            if not isinstance(number,int) or number<self.offset:raise ValueError('Invalid update ID')
            self.forward(update)
            self.offset=number+1


class PollingRenderer(Client):
    def __init__(self,worker,secret,telegram):
        super().__init__(worker,secret)
        self.telegram=telegram

    def fetch_input(self,prefix,which,lease):
        print('Requesting '+which+' reference',flush=True)
        status,value=self.request(prefix+'/'+which+'-id',lease=lease)
        if status!=200:return status,value
        return self.download_telegram(json.loads(value)['fileId'],which)

    def download_telegram(self,file_id,which):
        print('Downloading '+which+' from Telegram',flush=True)
        for attempt in range(3):
            try:
                data=self.telegram.download(file_id)
                print(which+' download complete: '+str(len(data))+' bytes',flush=True)
                return 200,data
            except urllib.error.HTTPError as error:
                if error.code not in (429,500,502,503,504) or attempt==2:raise
            except (OSError,urllib.error.URLError):
                if attempt==2:raise
            print(which+' download retry',flush=True)
            time.sleep(2**(attempt+1))


    def fetch_input_to_path(self,prefix,which,lease,path):
        request=urllib.request.Request(self.base+prefix+'/'+which+'-id',headers={'Authorization':'Bearer '+self.secret,'X-Render-Lease':lease})
        with self.opener.open(request,timeout=40) as response:
            status=response.status;value=response.read(4097);version=response.headers.get('X-Render-Input-Version','')
        if status!=200:return status,0
        if len(value)>4096:raise ValueError('Input metadata too large')
        meta=json.loads(value)
        if not re.fullmatch(r'[a-f0-9]{64}',version):
            version=hashlib.sha256(value).hexdigest() if meta.get('fileId') else ''
        mark=path.with_suffix('.version')
        cache=getattr(self,'work_root',None)
        adcache=cache/'advert.mov' if cache and which=='ad' and version else None
        admark=cache/'advert.version' if adcache else None
        def cached(p,m):
            return bool(version and p.is_file() and m.is_file() and m.read_text(encoding='ascii')==version+':'+str(p.stat().st_size) and p.stat().st_size>0)
        if cached(path,mark):return 200,path.stat().st_size
        # A changed or incomplete input makes any cached render invalid.
        for p in (path.parent/'ready.mp4',path.parent/'ready.complete',path,mark):p.unlink(missing_ok=True)
        if adcache and cached(adcache,admark):
            shutil.copyfile(adcache,path);mark.write_text(version+':'+str(path.stat().st_size),encoding='ascii');return 200,path.stat().st_size
        def finish():
            if version:mark.write_text(version+':'+str(path.stat().st_size),encoding='ascii')
            if adcache:
                admark.unlink(missing_ok=True);shutil.copyfile(path,adcache);admark.write_text(version+':'+str(adcache.stat().st_size),encoding='ascii')
        if meta.get('kind')!='direct':
            status,data=self.download_telegram(meta['fileId'],which)
            if status==200 and data:path.write_bytes(data);finish()
            return status,len(data)
        size=meta.get('size')
        if not isinstance(size,int) or not 0<size<=700000000:raise ValueError('Invalid direct input size')
        req=urllib.request.Request(self.base+prefix+'/'+which+'-data',headers={'Authorization':'Bearer '+self.secret,'X-Render-Lease':lease})
        for attempt in range(2):
            try:
                deadline=time.monotonic()+360;count=0
                with self.opener.open(req,timeout=60) as response,path.open('wb') as out:
                    if response.status!=200:return response.status,0
                    while True:
                        if time.monotonic()>deadline:raise TimeoutError('Direct input timeout')
                        chunk=response.read(512*1024)
                        if not chunk:break
                        count+=len(chunk)
                        if count>size:raise ValueError('Direct input exceeded size')
                        out.write(chunk)
                if count!=size:raise OSError('Incomplete direct input')
                finish()
                return 200,count
            except (OSError,urllib.error.URLError):
                path.unlink(missing_ok=True)
                if attempt:raise
                time.sleep(2)


def bootstrap(worker,renderer_secret,private_key,output,http=None):
    """Retrieve ciphertext only, decrypt locally; do not print token, URL, or raw exceptions."""
    status,body=(http or HttpClient()).request(worker.rstrip('/')+'/internal/telegram-poll/bootstrap',auth=renderer_secret)
    if status!=200:raise ValueError('Encrypted bootstrap unavailable')
    ciphertext=base64.b64decode(json.loads(body)['ciphertext'],validate=True)
    if len(ciphertext)!=256:raise ValueError('Invalid encrypted bootstrap')
    proc=subprocess.run(['openssl','pkeyutl','-decrypt','-inkey',private_key,'-pkeyopt','rsa_padding_mode:oaep',
                         '-pkeyopt','rsa_oaep_md:sha256','-pkeyopt','rsa_mgf1_md:sha256'],
                        input=ciphertext,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True)
    token=proc.stdout.decode('ascii')
    if not TOKEN_PATTERN.fullmatch(token):raise ValueError('Decrypted token not valid')
    private_write(output,proc.stdout)
    print('Bot token saved in private file',flush=True)


def recover(worker,private_key,bot_output,renderer_output,http=None):
    if pathlib.Path(bot_output).exists() or pathlib.Path(renderer_output).exists():
        raise ValueError('Recovery requires fresh private destination files')
    key_mode=pathlib.Path(private_key).stat().st_mode
    if key_mode&0o077:raise ValueError('Private key permissions invalid')
    now=int(time.time()*1000);nonce=secrets.token_hex(16)
    message=(RECOVERY_DOMAIN+'\n'+str(now)+'\n'+nonce).encode()
    sig=subprocess.run(['openssl','dgst','-sha256','-sign',private_key,'-sigopt','rsa_padding_mode:pss',
                        '-sigopt','rsa_pss_saltlen:32'],input=message,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True).stdout
    status,body=(http or HttpClient()).request(worker.rstrip('/')+'/internal/telegram-poll/recover',
        payload={'timestamp':now,'nonce':nonce,'signature':base64.b64encode(sig).decode('ascii')})
    if status!=200:raise ValueError('Recovery unavailable')
    payload=json.loads(body)
    def decrypt(name):
        ciphertext=base64.b64decode(payload[name],validate=True)
        if len(ciphertext)!=256:raise ValueError('Invalid encrypted recovery')
        return subprocess.run(['openssl','pkeyutl','-decrypt','-inkey',private_key,'-pkeyopt','rsa_padding_mode:oaep',
            '-pkeyopt','rsa_oaep_md:sha256','-pkeyopt','rsa_mgf1_md:sha256'],input=ciphertext,
            stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True).stdout
    token=decrypt('tokenCiphertext');renderer=decrypt('rendererCiphertext')
    if not TOKEN_PATTERN.fullmatch(token.decode('ascii')) or not re.fullmatch(r'[\w-]{32,256}',renderer.decode('ascii'),flags=re.ASCII):
        raise ValueError('Recovered private secrets invalid')
    private_write(bot_output,token);private_write(renderer_output,renderer)
    print('Bot and renderer secrets recovered in private files (0600)',flush=True)


def valid_worker(url):
    p=urllib.parse.urlsplit(url)
    return p.scheme=='https' and p.hostname=='digital-goods-service.zlotunsr-boiko.workers.dev' and not p.username and not p.password and p.path in ('','/') and not p.query and not p.fragment


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=['bootstrap','recover','verify','register-webhook','poller','notifier','renderer','check','auto-bridge'])
    parser.add_argument('--worker',default='https://digital-goods-service.zlotunsr-boiko.workers.dev')
    parser.add_argument('--renderer-secret-file')
    parser.add_argument('--bot-token-file')
    parser.add_argument('--private-key')
    parser.add_argument('--clear-webhook',action='store_true')
    parser.add_argument('--once',action='store_true')
    args=parser.parse_args()
    if not valid_worker(args.worker):return 2
    try:
        if args.mode=='recover':
            if not args.private_key:raise ValueError('Private key required')
            recover(args.worker,args.private_key,args.bot_token_file,args.renderer_secret_file)
            return 0
        renderer_secret=os.environ.get('VIDEO_RENDERER_SECRET') or read_secret(args.renderer_secret_file)
        if args.mode=='bootstrap':
            if not args.private_key:raise ValueError('Private key required')
            bootstrap(args.worker,renderer_secret,args.private_key,args.bot_token_file)
            return 0
        telegram=TelegramAPI(os.environ.get('VIDEO_BOT_TOKEN') or read_secret(args.bot_token_file))
        if args.mode in ('check','auto-bridge'):
            telegram.verify_identity()
            webhook=telegram.rpc('getWebhookInfo').get('url')
            if webhook not in ('',None,WEBHOOK_URL):raise ValueError('Unrelated webhook')
            if args.mode=='check':
                client=PollingRenderer(args.worker,renderer_secret,telegram)
                status,_=client.request('/diagnostics',limit=524288)
                if status!=200:raise ValueError('Renderer auth failed')
                print('Renderer authorization verified; no task claimed',flush=True)
                return 0
            args.mode='notifier' if webhook==WEBHOOK_URL else 'poller'
        if args.mode=='register-webhook':
            PollBridge(args.worker,telegram).register_webhook()
            return 0
        if args.mode=='notifier':
            telegram.verify_identity()
            if telegram.rpc('getWebhookInfo').get('url')!=WEBHOOK_URL:
                raise ValueError('Verified webhook required')
            bridge=PollBridge(args.worker,telegram)
            while True:
                try:
                    if time.monotonic()-bridge.last_heartbeat>30:
                        bridge.ready();bridge.last_heartbeat=time.monotonic()
                    bridge.notifications()
                    if args.once:return 0
                    time.sleep(5)
                except (OSError,ValueError,KeyError,urllib.error.URLError):
                    print('Notifier temporarily unavailable; retrying',flush=True)
                    if args.once:return 1
                    time.sleep(8)
        if args.mode in ('verify','poller'):
            telegram.verify(clear_webhook=args.clear_webhook)
            if args.mode=='verify':return 0
            bridge=PollBridge(args.worker,telegram)
            status,_=bridge.request('/restore-poll')
            if status!=204:raise ValueError('Poll fallback not confirmed')
            while True:
                try:
                    bridge.iterate()
                    if args.once:return 0
                except (OSError,ValueError,KeyError,urllib.error.URLError):
                    print('Polling temporarily unavailable; retrying',flush=True)
                    if args.once:return 1
                    time.sleep(8)
        client=PollingRenderer(args.worker,renderer_secret,telegram)
        os.chdir(pathlib.Path(__file__).resolve().parent)
        while True:
            try:
                found=client.step()
                if args.once:return 0
                if not found:time.sleep(10)
            except (OSError,ValueError,KeyError,urllib.error.URLError):
                print('Renderer temporarily unavailable; retrying',flush=True)
                if args.once:return 1
                time.sleep(10)
    except KeyboardInterrupt:return 0
    except urllib.error.HTTPError as error:
        print('Operation rejected: HTTP '+str(error.code),file=sys.stderr,flush=True)
        return 1
    except ValueError as error:
        # Only locally authored reason text is printed; never print user content or upstream exceptions.
        print('Operation unavailable: check private files, expected bot and webhook status',file=sys.stderr,flush=True)
        return 1
    except (OSError,KeyError,subprocess.SubprocessError,urllib.error.URLError):
        print('Operation unavailable; network or private input',file=sys.stderr,flush=True)
        return 1


if __name__=='__main__':raise SystemExit(main())
