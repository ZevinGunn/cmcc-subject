"""只有签到视频任务用到。外部取流走已绑定的 HTTP 客户端，播放器仅能访问本次播放的本机端口。"""
from contextlib import closing, contextmanager
from functools import partial
from http.client import HTTPConnection, HTTPSConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import PurePosixPath
import re
import secrets
import subprocess
from threading import Thread
import time
from urllib.parse import urljoin, urlsplit

from modules.checkin.client import CheckinError


@contextmanager
def open_media(url, byte_range):
    from direct_network import direct_connect

    headers = {'Connection': 'close', 'Accept-Encoding': 'identity'}
    if byte_range and re.fullmatch(r'bytes=\d+-\d*', byte_range):
        headers['Range'] = byte_range
    for _ in range(5):
        target = urlsplit(url)
        if target.scheme not in ('http', 'https') or not target.hostname or target.username is not None:
            raise ValueError('媒体地址无效')
        client = HTTPSConnection if target.scheme == 'https' else HTTPConnection
        # HTTP/1.1 长连接可能仍持有响应，必须等下游读取完毕才能关闭。
        with closing(client(target.hostname, target.port, timeout=8)) as conn:
            conn._create_connection = partial(direct_connect, public_only=True)
            conn.request('GET', target._replace(scheme='', netloc='', fragment='').geturl() or '/', headers=headers)
            with conn.getresponse() as response:
                if response.status in (200, 206):
                    yield response, url
                    return
                redirect = response.getheader('Location')
                if not redirect or response.status not in (301, 302, 303, 307, 308):
                    break
                url = urljoin(url, redirect)
    raise OSError('视频源无法访问')


def media_handler():
    sources = {}

    # 不接收 URL 参数。仅将官方返回的初始 URL 及清单里的资源映射为本次随机路径。
    def register(url):
        ext = PurePosixPath(urlsplit(url).path).suffix
        key = '/' + secrets.token_hex(16) + (ext if re.fullmatch(r'\.[a-zA-Z0-9]{1,8}', ext) else '')
        if len(sources) >= 4096:
            raise ValueError('视频资源过多')
        sources[key] = url
        return key

    def playlist(response, base):
        data = response.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            raise ValueError('视频清单过大')
        lines = []
        for line in data.decode('utf-8-sig').splitlines():
            if line.startswith('#'):
                line = re.sub(r'URI="([^"]+)"', lambda m: 'URI="' + register(urljoin(base, m[1])) + '"', line)
            elif line.strip():
                line = register(urljoin(base, line.strip()))
            lines.append(line)
        return ('\n'.join(lines) + '\n').encode()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # 不记录临时路径、源 URL 或上游错误内容。

        def do_GET(self):
            url = sources.get(self.path)
            if not url:
                return self.send_error(404)
            try:
                with open_media(url, self.headers.get('Range')) as (response, base):
                    self.write_media(response, base)
            except (OSError, HTTPException, ValueError):
                self.close_connection = True

        def write_media(self, response, base):
            mime = response.getheader('Content-Type', 'application/octet-stream').split(';')[0]
            if urlsplit(base).path.lower().endswith('.m3u8') or 'mpegurl' in mime.lower():
                body = playlist(response, base)
                self.send_response(200)
                self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(response.status)
            for name in ('Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'):
                value = response.getheader(name)
                if value and '\r' not in value and '\n' not in value:
                    self.send_header(name, value)
            self.end_headers()
            while chunk := response.read(65536):
                self.wfile.write(chunk)

    return Handler, register


def play_media(url, seconds):
    try:
        from imageio_ffmpeg import get_ffmpeg_exe
        handler, register = media_handler()
        with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
            port = server.server_port
            source = f'http://127.0.0.1:{port}' + register(url)
            profile = f'(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:{port}"))'
            thread = Thread(target=server.serve_forever, args=(0.1,), daemon=True)
            thread.start()
            try:
                # 禁止 FFmpeg 默认的起播突发，让短片也按实际时长播放。
                start = time.monotonic()
                result = subprocess.run([
                    '/usr/bin/sandbox-exec', '-p', profile, get_ffmpeg_exe(), '-nostdin', '-v', 'error',
                    '-protocol_whitelist', 'http,tcp,crypto', '-re', '-readrate_initial_burst', '0.001',
                    '-i', source, '-t', str(seconds),
                    '-map', '0:v:0', '-an', '-progress', 'pipe:1', '-nostats', '-f', 'null', '-',
                ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=seconds + 30)
                elapsed = time.monotonic() - start
            finally:
                server.shutdown()
                thread.join()
        progress = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        played = float(progress.get('out_time_us', '0')) / 1000000
        frames = int(progress.get('frame', '0'))
        if result.returncode == 0 and frames > 0 and played >= seconds and elapsed >= seconds:
            return {'played_seconds': played, 'frames': frames}
    except (ImportError, OSError, RuntimeError, subprocess.TimeoutExpired, ValueError):
        pass
    raise CheckinError('未能通过本机网卡完成视频播放，未提交完成记录。', 'PLAYBACK_INCOMPLETE')
