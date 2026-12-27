"""Private, network-isolated FFmpeg endpoint. Never receives bot credentials."""
import json
import math
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, HTTPServer

LIMIT = 20 * 1024 * 1024


def validate(path, insert):
    info = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
        '-show_entries', 'format=duration:stream=codec_type,width,height',
        '-of', 'json', str(path)], timeout=12, stderr=subprocess.DEVNULL))
    duration = float(info['format']['duration'])
    video = next(s for s in info['streams'] if s['codec_type'] == 'video')
    if not math.isfinite(duration) or duration<=0 or not 0 < video['width'] * video['height'] <= 4096 * 2160:
        raise ValueError()


class RenderTimeoutError(ValueError):
    pass


class OutputLimitError(ValueError):
    pass


def render(source, insert, output):
    with subprocess.Popen([sys.executable, 'overlay.py', source, insert, output],
                          start_new_session=os.name!='nt', creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name=='nt' else 0, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            result=proc.wait(timeout=240)
            if result or not output.exists() or output.stat().st_size<=0:
                raise ValueError()
            if output.stat().st_size>30_000_000:
                raise OutputLimitError()
        except subprocess.TimeoutExpired:
            if os.name=='nt':
                subprocess.run(['taskkill','/PID',str(proc.pid),'/T','/F'],check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
            else:os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            raise RenderTimeoutError()


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(204 if self.path == '/health' else 404)
        self.end_headers()

    def save(self, path, length):
        if not 0 < length <= LIMIT:
            raise ValueError()
        with path.open('wb') as out:
            while length:
                chunk = self.rfile.read(min(65536, length))
                if not chunk:
                    raise ValueError()
                out.write(chunk)
                length -= len(chunk)

    def do_POST(self):
        with tempfile.TemporaryDirectory() as work:
            source, insert, output = (pathlib.Path(work) / n for n in ('source.mov', 'insert.mov', 'out.mp4'))
            try:
                first, total = int(self.headers['X-First-Bytes']), int(self.headers['Content-Length'])
                if self.path == '/check' and first == total:
                    self.save(insert, first)
                    validate(insert, True)
                    self.send_response(204)
                    self.end_headers()
                    return
                if self.path != '/render' or not 0 < total-first <= LIMIT:
                    raise ValueError()
                self.save(source, first)
                self.save(insert, total-first)
                validate(source, False)
                validate(insert, True)
                render(source, insert, output)
            except (ValueError, KeyError, TypeError, StopIteration, OSError, subprocess.SubprocessError):
                self.send_error(422)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp4')
            self.send_header('Content-Length', str(output.stat().st_size))
            self.end_headers()
            with output.open('rb') as f:
                shutil.copyfileobj(f, self.wfile)


if __name__ == '__main__':
    HTTPServer(('0.0.0.0', 8080), Handler).serve_forever()
