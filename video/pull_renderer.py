"""Private outbound-only renderer. Receives leased media, never bot or store credentials."""
import argparse
import getpass
import json
import os
import pathlib
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from server import validate, render

LIMIT = 20_000_000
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

    def request(self, path, *, lease=None, data=None, method='GET', limit=4096, content_type=None):
        headers = {'Authorization': 'Bearer ' + self.secret}
        if lease:
            headers['X-Render-Lease'] = lease
        if content_type:
            headers['Content-Type'] = content_type
        req = urllib.request.Request(self.base+path, data=data, method=method, headers=headers)
        with self.opener.open(req, timeout=100) as response:
            value = response.read(limit+1)
            if len(value) > limit:
                raise ValueError('Response too large')
            return response.status, value

    def step(self):
        status, content = self.request('/claim', data=b'', method='POST')
        if status == 204:
            return False
        job = json.loads(content)
        job_id, lease, is_insert = job['id'], job['lease'], job['insert']
        if not isinstance(job_id, int) or job_id < 0 or not isinstance(lease, str) or len(lease)!=36:
            raise ValueError('Invalid claim')
        prefix = '/' + str(job_id)
        with tempfile.TemporaryDirectory() as work:
            src, ad, out = (pathlib.Path(work)/x for x in ('source.mov','insert.mov','ready.mp4'))
            source_status, source = self.request(prefix+'/source', lease=lease, limit=LIMIT)
            if source_status != 200 or not source:
                raise ValueError('Invalid source')
            src.write_bytes(source)
            if not is_insert:
                ad_status, ad_data = self.request(prefix+'/ad', lease=lease, limit=LIMIT)
                if ad_status != 200 or not ad_data:
                    raise ValueError('Invalid insert')
                ad.write_bytes(ad_data)
            try:
                validate(src, is_insert)
                if is_insert:
                    output = b''
                else:
                    validate(ad, True)
                    render(src, ad, out)
                    if not 0 < out.stat().st_size <= OUT_LIMIT:
                        raise ValueError('Output too large')
                    output = out.read_bytes()
            except Exception:
                # Validation/render failure only; network errors leave a retryable lease.
                self.request(prefix+'/failed', lease=lease, data=b'', method='POST')
                print(f'Job {job_id}: failed', flush=True)
                return True
            self.request(prefix+'/ready', lease=lease, data=output, method='POST',
                         content_type=None if is_insert else 'video/mp4')
            print(f'Job {job_id}: ready', flush=True)
            return True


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
