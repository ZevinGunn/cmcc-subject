import json
import os
import tempfile
from pathlib import Path
import socket
import sys
from unittest import TestCase, skipUnless
from unittest.mock import Mock, patch

from curl_cffi import Curl, CurlOpt, ffi, requests
from curl_cffi.requests.exceptions import RequestException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import direct_network as direct
sys.path.pop(0)

ROUTE = ('en2', '192.168.8.5', ('192.168.8.1',))


class DirectNetworkTests(TestCase):
    def setUp(self):
        direct._network.cache_clear()
        direct._addresses.cache_clear()
        self.addCleanup(direct._network.cache_clear)
        self.addCleanup(direct._addresses.cache_clear)

    def test_route_renewal_and_missing_physical_network(self):
        with patch.object(direct, '_read', side_effect=[
            'interface: en2', ROUTE[1], '127.0.0.1, 192.168.8.1', 'interface: utun7',
            'interface: en0', ROUTE[1], '198.18.0.3',
        ]) as read, patch('time.monotonic', side_effect=[0, 29, 30, 31]):
            self.assertEqual(direct.network(), ROUTE)
            self.assertEqual(direct.network(), ROUTE)
            self.assertEqual(read.call_count, 3)
            for _ in range(2):
                with self.assertRaises(OSError):
                    direct.network()

    def test_dns_rejects_tunnel_and_does_not_fall_back(self):
        with patch.object(direct, '_read', return_value='alias.invalid.\n198.19.1.1') as dig:
            with self.assertRaises(OSError):
                direct._addresses('example.invalid', ROUTE[1], ROUTE[2], 0)
            self.assertEqual(dig.call_args.args[1:4], ('-b', ROUTE[1], '@192.168.8.1'))

    def test_media_does_not_allow_local_or_private_destinations_even_after_resolution(self):
        with patch.object(direct, 'network', return_value=ROUTE), \
             patch.object(socket, 'socket') as factory, patch.object(direct, '_original_connect') as fallback:
            for host in ('localhost', '127.0.0.1', '::1', '192.168.1.5', '100.64.0.1', '198.18.0.1'):
                with self.assertRaises(OSError):
                    direct.direct_connect((host, 443), public_only=True)
            with patch.object(direct, '_addresses', return_value=['10.0.0.1']):
                with self.assertRaises(OSError):
                    direct.direct_connect(('media.invalid', 443), public_only=True)
            factory.assert_not_called()
            fallback.assert_not_called()

    def test_standard_client_binds_before_connecting_and_closes_on_error(self):
        with patch.object(direct, 'network', return_value=ROUTE), \
             patch.object(socket, 'if_nametoindex', return_value=8), \
             patch.object(socket, 'socket') as factory, patch.object(direct, '_original_connect') as fallback:
            sock = factory.return_value
            sock.getsockopt.return_value = 8
            sock.getsockname.return_value = (ROUTE[1], 5050)
            self.assertIs(direct.direct_connect(('192.0.2.1', 443), 5), sock)
            sock.setsockopt.assert_called_once_with(socket.IPPROTO_IP, getattr(socket, 'IP_BOUND_IF', 25), 8)
            sock.bind.assert_called_once_with((ROUTE[1], 0))
            sock.connect.assert_called_once_with(('192.0.2.1', 443))
            sock.bind.side_effect = OSError()
            with self.assertRaises(OSError):
                direct.direct_connect(('192.0.2.2', 443))
            sock.close.assert_called_once()
            sock.connect.assert_called_once()
            sock.bind.side_effect = None
            sock.getsockopt.return_value = 0
            with self.assertRaisesRegex(OSError, '网卡绑定'):
                direct.direct_connect(('192.0.2.3', 443))
            sock.connect.assert_called_once()
            sock.getsockopt.return_value = 8
            sock.getsockname.return_value = ('198.18.0.1', 5050)
            with self.assertRaisesRegex(OSError, '源地址'):
                direct.direct_connect(('192.0.2.4', 443))
            self.assertEqual(sock.close.call_count, 3)
            fallback.assert_not_called()
            direct.direct_connect(('127.0.0.1', 9999))
            fallback.assert_called_once()

    def test_curl_overrides_environment_and_explicit_proxies_without_replay(self):
        base = requests.Session
        proxy = 'http://127.0.0.1:7890'
        with patch.dict(os.environ, HTTPS_PROXY=proxy, all_proxy=proxy), patch.object(sys, 'platform', 'darwin'), \
             patch.object(requests.session, 'set_curl_options') as setup, \
             patch.object(direct, '_install_socket_guards') as guard, patch.object(direct, '_service', None), \
             patch.object(requests, 'Session', base), patch.object(socket, 'create_connection', Mock()), \
             patch.object(direct, 'network', return_value=ROUTE) as network, patch.object(base, 'request') as send:
            original = {CurlOpt.PROXY: proxy}
            handle = Mock()
            def request(method, url, **kwargs):
                return requests.session.set_curl_options(handle, url=url, curl_options=original)
            send.side_effect = request
            direct.install()
            direct.install()
            self.assertNotIn('HTTPS_PROXY', os.environ)
            self.assertNotIn('all_proxy', os.environ)
            self.assertEqual(os.environ['NO_PROXY'], '*')
            with requests.Session(proxy=proxy) as client:
                client.get('https://test.invalid', proxy=proxy)
                self.assertFalse(client.trust_env)
                self.assertNotIn('proxy', send.call_args.kwargs)
                guard.assert_called_once_with(handle, ROUTE[0], ROUTE[1], None)
                self.assertEqual(original, {CurlOpt.PROXY: proxy})
                options = setup.call_args.kwargs['curl_options']
                for option, value in [(CurlOpt.INTERFACE, 'if!en2'), (CurlOpt.DNS_SERVERS, '192.168.8.1'),
                                      (CurlOpt.DNS_INTERFACE, 'en2'), (CurlOpt.DNS_LOCAL_IP4, ROUTE[1]),
                                      (CurlOpt.IPRESOLVE, 1), (CurlOpt.PROXY, ''), (CurlOpt.NOPROXY, '*')]:
                    self.assertEqual(options[option], value)
                network.side_effect = OSError('offline')
                with self.assertRaises(RequestException):
                    client.post('https://test.invalid')
                with self.assertRaises(RequestException):
                    client.get('https://198.18.1.4')
                setup.assert_called_once()
                client.get('http://localhost/')
                guard.assert_called_once()
                local = setup.call_args.kwargs['curl_options']
                self.assertEqual(options[CurlOpt.INTERFACE], 'if!en2')
                self.assertEqual(local[CurlOpt.INTERFACE], 'if!lo0')
                self.assertNotIn(CurlOpt.DNS_SERVERS, local)

    @skipUnless(sys.platform == 'darwin', 'Darwin IP_BOUND_IF')
    def test_curl_guards_before_request(self):
        handle = Curl()
        self.addCleanup(handle.close)
        direct._install_socket_guards(handle, 'lo0', '127.0.0.1', None)
        bind, check = handle._direct_callbacks
        with socket.socket() as sock:
            self.assertEqual(bind(ffi.NULL, sock.fileno(), 0), 0)
            self.assertEqual(sock.getsockopt(socket.IPPROTO_IP, direct._BOUND_IF), socket.if_nametoindex('lo0'))
        self.assertEqual(bind(ffi.NULL, -1, 0), 1)
        self.assertEqual(check(ffi.NULL, b'192.0.2.1', b'127.0.0.1', 443, 5050), 0)
        self.assertEqual(check(ffi.NULL, b'192.0.2.1', b'198.18.0.1', 443, 5050), 1)
        self.assertEqual(check(ffi.NULL, b'198.18.0.1', b'127.0.0.1', 443, 5050), 1)

    def test_connection_sample_is_private_and_optional(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(direct, '_SAMPLE_DIR', Path(folder)), \
             patch.object(direct, '_last_sample', 0), patch('time.monotonic', side_effect=[5, 5.1, 6, 7]):
            def observe(port):
                direct._observe('workspace', ROUTE[0], ROUTE[1], port, '192.0.2.1')
            file = Path(folder) / 'workspace.json'
            observe(5050)
            observe(5051)
            self.assertEqual(json.loads(file.read_text())['localPort'], 5050)
            observe(5052)
            data = json.loads(file.read_text())
            self.assertEqual(data['localPort'], 5052)
            self.assertEqual(set(data), {'device', 'localAddress', 'localPort', 'remoteAddress', 'connectedAt'})
            self.assertEqual(file.stat().st_mode & 0o077, 0)
            with patch.object(Path, 'replace', side_effect=OSError('read only')):
                observe(5053)
            self.assertEqual(list(Path(folder).iterdir()), [file])
            self.assertEqual(json.loads(file.read_text()), data)
