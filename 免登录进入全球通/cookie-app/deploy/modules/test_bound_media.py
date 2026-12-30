"""真实解码本地合成视频。所有上游请求均在 open_media 边界替换。"""
from contextlib import nullcontext
from io import BytesIO
from types import SimpleNamespace
import subprocess
import sys
from unittest import TestCase, skipUnless
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

if sys.platform == 'darwin':
    from server import create_app  # 先加载内嵌活动包及其依赖路径
    from imageio_ffmpeg import get_ffmpeg_exe
    from modules.checkin.client import CheckinError
    from bound_media import open_media, play_media


class MediaResponse(BytesIO):
    status = 200

    def __init__(self, data, mime='video/mp2t'):
        super().__init__(data)
        self.headers = {'content-type': mime, 'content-length': str(len(data))}

    def getheader(self, name, default=None):
        return self.headers.get(name.lower(), default)


@skipUnless(sys.platform == 'darwin', '本机媒体沙箱仅用于 macOS')
class BoundMediaTest(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.video = subprocess.run([
            get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
            'testsrc2=size=64x64:rate=24:duration=2', '-c:v', 'mpeg2video', '-f', 'mpegts', 'pipe:1',
        ], check=True, stdout=subprocess.PIPE, timeout=15).stdout

    def assert_plays(self, url):
        with patch('bound_media.subprocess.run', wraps=subprocess.run) as run:
            result = play_media(url, 0.5)
        self.assertGreaterEqual(result['played_seconds'], 0.5)
        self.assertGreater(result['frames'], 0)
        args = run.call_args.args[0]
        self.assertEqual(args[0], '/usr/bin/sandbox-exec')
        source = urlsplit(args[args.index('-i') + 1])
        self.assertEqual(source.hostname, '127.0.0.1')
        self.assertNotIn(url, args)

    def test_redirect_and_http11_body_survive_until_read(self):
        before, after = Mock(), Mock()
        before.makefile.return_value = BytesIO(b'HTTP/1.1 302 Found\r\nLocation: /real.ts\r\nContent-Length: 0\r\n\r\n')
        after.makefile.return_value = BytesIO(b'HTTP/1.1 206 Partial Content\r\nContent-Length: 3\r\n\r\nabc')
        connect = Mock(side_effect=[before, after])
        with patch.dict(sys.modules, {'direct_network': SimpleNamespace(direct_connect=connect)}):
            with open_media('http://fixture.invalid/first', 'bytes=0-2') as (response, url):
                before.close.assert_called_once()
                after.close.assert_not_called()
                self.assertEqual(url, 'http://fixture.invalid/real.ts')
                self.assertEqual(response.read(), b'abc')
            after.close.assert_called_once()
        self.assertEqual(connect.call_count, 2)
        for call in connect.call_args_list:
            self.assertTrue(call.kwargs['public_only'])
        self.assertIn(b'Range: bytes=0-2', after.sendall.call_args.args[0])

    def test_transport_stream(self):
        url = 'https://fixture.invalid/example.ts'
        with patch('bound_media.open_media', side_effect=lambda *_: nullcontext((MediaResponse(self.video), url))) as fetch:
            self.assert_plays(url)
        self.assertEqual({call.args[0] for call in fetch.call_args_list}, {url})

    def test_hls_segment_resolves_against_final_playlist_url(self):
        playlist = 'https://fixture.invalid/example.m3u8'
        final = 'https://fixture.invalid/live/channel/index.m3u8'
        segment = 'https://fixture.invalid/live/channel/parts/first.ts'
        manifest = (b'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                    b'#EXTINF:2.0,\nparts/first.ts\n#EXT-X-ENDLIST\n')

        def upstream(url, byte_range):
            if url == playlist:
                return nullcontext((MediaResponse(manifest, 'application/vnd.apple.mpegurl'), final))
            if url == segment:
                return nullcontext((MediaResponse(self.video), segment))
            raise ValueError('未预期的媒体地址')

        with patch('bound_media.open_media', side_effect=upstream) as fetch:
            self.assert_plays(playlist)
        self.assertEqual({call.args[0] for call in fetch.call_args_list}, {playlist, segment})

    def test_invalid_video_does_not_report_completion(self):
        url = 'https://fixture.invalid/broken.ts'
        with patch('bound_media.open_media', side_effect=lambda *_: nullcontext((MediaResponse(b'not video'), url))) as fetch:
            with self.assertRaises(CheckinError) as error:
                play_media(url, 0.5)
        fetch.assert_called()
        self.assertEqual(error.exception.code, 'PLAYBACK_INCOMPLETE')
