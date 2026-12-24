"""Private temporary Telegram bridge; bot token is read from mode-0600 file only."""
import argparse
import base64
import hashlib
import hmac
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from pull_renderer import Client, NoRedirect, LIMIT

DOMAIN = b'ZlotunVideoStudio/telegram-poll/v1'
BOT_NAME = 'zlotunvideostudiobot'
TOKEN_PATTERN = re.compile(r'[1-9]\d{5,16}:[\w-]{25,256}', re.ASCII)


def read_secret(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'r') as f:
        mode = os.fstat(f.fileno()).st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            raise ValueError('Secret file must be regular and private (0600)')
        value = f.read(1024).strip()
    if not value:
        raise ValueError('Empty secret')
    return value


def private_write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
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
        with self.opener.open(req,timeout=timeout) as response:
            value=response.read(limit+1)
            if len(value)>limit: raise ValueError('Response limit exceeded')
            return response.status,value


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

    def verify(self, clear_webhook=False):
        me=self.rpc('getMe')
        if not me.get('is_bot') or str(me.get('username','')).lower()!=BOT_NAME:
            raise ValueError('Token belongs to another bot')
        print('Telegram getMe verified: @ZlotunVideoStudioBot',flush=True)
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
        status,data=self.http.request('https://api.telegram.org/file/bot'+self.token+'/'+path,method='GET',limit=LIMIT)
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
        for row in json.loads(body):
            id,owner,text=row.get('id'),row.get('owner'),row.get('text')
            if not isinstance(id,int) or id<=0 or not re.fullmatch(r'[1-9]\d{0,15}',str(owner)) or not isinstance(text,str):
                raise ValueError('Invalid notification')
            self.telegram.rpc('sendMessage',{'chat_id':owner,'text':text[:4096]})
            status,_=self.request('/notifications/'+str(id)+'/ack')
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
        status,value=self.request(prefix+'/'+which+'-id',lease=lease)
        if status!=200:return status,value
        file_id=json.loads(value)['fileId']
        return 200,self.telegram.download(file_id)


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


def valid_worker(url):
    p=urllib.parse.urlsplit(url)
    return p.scheme=='https' and p.hostname=='digital-goods-service.zlotunsr-boiko.workers.dev' and not p.username and not p.password and p.path in ('','/') and not p.query and not p.fragment


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=['bootstrap','verify','poller','renderer'])
    parser.add_argument('--worker',default='https://digital-goods-service.zlotunsr-boiko.workers.dev')
    parser.add_argument('--renderer-secret-file',required=True)
    parser.add_argument('--bot-token-file',required=True)
    parser.add_argument('--private-key')
    parser.add_argument('--clear-webhook',action='store_true')
    parser.add_argument('--once',action='store_true')
    args=parser.parse_args()
    if not valid_worker(args.worker):return 2
    try:
        renderer_secret=read_secret(args.renderer_secret_file)
        if args.mode=='bootstrap':
            if not args.private_key:raise ValueError('Private key required')
            bootstrap(args.worker,renderer_secret,args.private_key,args.bot_token_file)
            return 0
        telegram=TelegramAPI(read_secret(args.bot_token_file))
        if args.mode in ('verify','poller'):
            telegram.verify(clear_webhook=args.clear_webhook)
            if args.mode=='verify':return 0
            bridge=PollBridge(args.worker,telegram)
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
                if not found:time.sleep(3)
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
