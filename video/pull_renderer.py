"""Private outbound-only renderer. Receives leased media, never bot or store credentials."""
import argparse
import getpass
import json
import os
import pathlib
import sys
import tempfile
import time
import threading
import contextlib
import shutil
import urllib.error
import urllib.parse
import urllib.request

from server import validate, render, RenderTimeoutError, OutputLimitError

LIMIT = 20 * 1024 * 1024
OUT_LIMIT = 30_000_000


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, base, secret):
        url = urllib.parse.urlsplit(base)
        if url.scheme != 'https' or not url.hostname or url.username or url.password or url.path not in ('', '/') or url.query or url.fragment:
            raise ValueError('Use the trusted HTTPS Worker address')
        if len(secret) < 32:
            raise ValueError('Renderer secret must be at least 32 characters')
        self.base = base.rstrip('/') + '/internal/video-renderer'
        self.secret = secret
        self.opener = urllib.request.build_opener(NoRedirect())
        self.opener.addheaders = [('User-agent','ZlotunVideoRenderer/1.0')]
        configured=os.environ.get('VIDEO_WORK_ROOT')
        self.work_root=pathlib.Path(configured) if configured else None
        if self.work_root:self.work_root.mkdir(parents=True,exist_ok=True)

    def request(self, path, *, lease=None, data=None, method='GET', limit=4096, content_type=None):
        headers = {'Authorization': 'Bearer ' + self.secret,'X-Render-Heartbeat':'v1'}
        if lease:
            headers['X-Render-Lease'] = lease
        if content_type:
            headers['Content-Type'] = content_type
        req = urllib.request.Request(self.base+path, data=data, method=method, headers=headers)
        timeout=100 if path.endswith('/ready') else 40
        attempts=3 if lease else 1
        for attempt in range(attempts):
            try:
                with self.opener.open(req, timeout=timeout) as response:
                    value = response.read(limit+1)
                    if len(value)>limit:raise ValueError('Response too large')
                    return response.status,value
            except urllib.error.HTTPError as error:
                if error.code not in (429,500,502,503,504) or attempt+1==attempts:raise
            except (OSError,urllib.error.URLError):
                if attempt+1==attempts:raise
            print('Worker request retry',flush=True)
            time.sleep(2**(attempt+1))

    def fetch_input(self,prefix,which,lease):
        return self.request(prefix+'/'+which,lease=lease,limit=LIMIT)

    def fetch_input_to_path(self,prefix,which,lease,path):
        status,data=self.fetch_input(prefix,which,lease)
        if status==200 and data:path.write_bytes(data)
        return status,len(data)

    def step(self):
        status, content = self.request('/claim', data=b'', method='POST')
        if status == 204:
            return False
        job = json.loads(content)
        job_id, lease, is_insert = job['id'], job['lease'], job['insert']
        if not isinstance(job_id, int) or job_id < 0 or not isinstance(lease, str) or len(lease)!=36:
            raise ValueError('Invalid claim')
        prefix = '/' + str(job_id)
        print(f'Job {job_id}: lease received',flush=True)
        def report(stage, payload):
            return self.request(prefix+'/'+stage, lease=lease, data=json.dumps(payload).encode(),
                                method='POST',content_type='application/json')

        stop_heartbeat=threading.Event()
        lease_lost=threading.Event()
        def heartbeat():
            while not stop_heartbeat.wait(25):
                try:self.request(prefix+'/heartbeat',lease=lease,data=b'',method='POST')
                except urllib.error.HTTPError as error:
                    if error.code==404:return # backwards compatibility with prior server
                    if error.code==409:lease_lost.set();return
                except (OSError,ValueError,urllib.error.URLError):pass
        heartbeat_thread=threading.Thread(target=heartbeat,daemon=True)
        heartbeat_thread.start()
        work_root=getattr(self,'work_root',None)
        if work_root:
            work_root.mkdir(parents=True,exist_ok=True)
            jobdir=work_root/str(job_id);jobdir.mkdir(exist_ok=True)
            now=time.time()
            for previous in work_root.iterdir():
                if previous.name.isdecimal() and previous!=jobdir and previous.is_dir() and not previous.is_symlink() and now-previous.stat().st_mtime>86400:
                    shutil.rmtree(previous,ignore_errors=True)
        try:
            with contextlib.nullcontext(str(jobdir)) if work_root else tempfile.TemporaryDirectory() as work:
                src, ad, out = (pathlib.Path(work)/x for x in ('source.mov','insert.mov','ready.mp4'))
                source_status, source = self.fetch_input_to_path(prefix,'source',lease,src)
                if source_status != 200 or not source:
                    report('failed', {'code':'download'})
                    return True
                if not is_insert:
                    ad_status, ad_data = self.fetch_input_to_path(prefix,'ad',lease,ad)
                    if ad_status != 200 or not ad_data:
                        report('failed', {'code':'missing_insert'})
                        return True
                print(f'Job {job_id}: inputs downloaded',flush=True)
                report('progress', {'percent':25})
                try:
                    validate(src, is_insert)
                except Exception:
                    report('failed', {'code':'invalid_insert' if is_insert else 'invalid_source'})
                    return True
                if is_insert:
                    output = b''
                else:
                    try:
                        validate(ad, True)
                    except Exception:
                        report('failed', {'code':'invalid_insert'})
                        return True
                    report('progress', {'percent':50})
                    print(f'Job {job_id}: FFmpeg started',flush=True)
                    marker=out.with_suffix('.complete')
                    try:
                        if not (out.exists() and marker.exists()):
                            out.unlink(missing_ok=True);marker.unlink(missing_ok=True)
                            render(src, ad, out)
                            validate(out,False)
                            marker.write_text(str(out.stat().st_size),encoding='ascii')
                        else:
                            validate(out,False)
                            if marker.read_text(encoding='ascii')!=str(out.stat().st_size):
                                raise ValueError('Cached output invalid')
                    except RenderTimeoutError:
                        report('failed', {'code':'render_timeout'})
                        return True
                    except OutputLimitError:
                        report('failed', {'code':'output_size'})
                        return True
                    except Exception:
                        report('failed', {'code':'render'})
                        return True
                    if not 0 < out.stat().st_size <= OUT_LIMIT:
                        report('failed', {'code':'output_size'})
                        return True
                    output = out.read_bytes()
                print(f'Job {job_id}: encoded',flush=True)
                report('progress', {'percent':80})
                report('progress', {'percent':95})
                if lease_lost.is_set():return True
                self.request(prefix+'/ready', lease=lease, data=output, method='POST',
                             content_type=None if is_insert else 'video/mp4')
                print(f'Job {job_id}: finished', flush=True)
                if work_root:shutil.rmtree(jobdir,ignore_errors=True)
                return True
        except urllib.error.HTTPError as error:
            if error.code == 409:
                # The owner cancelled the job or the lease expired. Never submit stale output.
                print(f'Job {job_id}: lease closed', flush=True)
                return True
            if error.code not in (429,500,502,503,504):raise
            try:report('retry',{'code':'network'})
            except Exception:print(f'Job {job_id}: retry acknowledgement pending',flush=True)
            return True
        except (OSError,urllib.error.URLError):
            try:report('retry',{'code':'network'})
            except Exception:print(f'Job {job_id}: retry acknowledgement pending',flush=True)
            return True
        except ValueError:
            try:report('failed',{'code':'download'})
            except Exception:print(f'Job {job_id}: failure acknowledgement pending',flush=True)
            return True
        finally:
            stop_heartbeat.set()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('worker', help='Trusted HTTPS Worker URL, no secret')
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    secret = os.environ.get('VIDEO_RENDERER_SECRET') or getpass.getpass('Renderer secret: ')
    client = Client(args.worker, secret)
    os.chdir(pathlib.Path(__file__).resolve().parent)
    while True:
        try:
            found = client.step()
            if args.once:
                return 0
            if not found:
                time.sleep(15)
        except (KeyboardInterrupt, SystemExit):
            return 0
        except (OSError, ValueError, KeyError, urllib.error.URLError):
            # Never log HTTP URLs or headers. Retry from the queue after its lease expires.
            print('Renderer temporarily unavailable', file=sys.stderr, flush=True)
            if args.once:
                return 1
            time.sleep(30)


if __name__ == '__main__':
    raise SystemExit(main())
