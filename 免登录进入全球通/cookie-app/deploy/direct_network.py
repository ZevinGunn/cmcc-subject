"""macOS 服务进程直连策略。只在服务入口安装，保留本机网关和测试进程的网络环境。"""
from datetime import datetime, timezone
from functools import lru_cache
import json
from pathlib import Path
import tempfile
import threading
from ipaddress import IPv4Address, ip_address
import os
import re
import runpy
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit

_original_connect = socket.create_connection
_BOUND_IF = getattr(socket, "IP_BOUND_IF", 25)
_SAMPLE_DIR = Path(__file__).resolve().parents[1] / ".workspace" / "activity-egress"
_sample_lock = threading.Lock()
_last_sample = 0
_service = None


def _observe(service, device, local, port, remote):
    """每个进程只保留最近的连接元数据。观测失败不得触发业务重试。"""
    global _last_sample
    if not service or not _sample_lock.acquire(blocking=False):
        return
    tmp = None
    try:
        now = time.monotonic()
        if now - _last_sample < 0.5:
            return
        _last_sample = now
        _SAMPLE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=_SAMPLE_DIR, mode="w", delete=False) as f:
            tmp = Path(f.name)
            json.dump(dict(device=device, localAddress=local, localPort=port, remoteAddress=remote,
                           connectedAt=datetime.now(timezone.utc).isoformat(timespec="milliseconds")), f)
        tmp.replace(_SAMPLE_DIR / (service + ".json"))
    except OSError:
        if tmp:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    finally:
        _sample_lock.release()


def _bind_interface(sock, interface):
    index = socket.if_nametoindex(interface)
    sock.setsockopt(socket.IPPROTO_IP, _BOUND_IF, index)
    if not index or sock.getsockopt(socket.IPPROTO_IP, _BOUND_IF) != index:
        raise OSError("无法确认物理网卡绑定")


def _read(*args):
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=3).strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def _ipv4(value):
    try:
        addr = IPv4Address(value)
    except ValueError:
        return False
    return not (addr.is_loopback or addr.is_unspecified or addr.is_link_local or addr.is_multicast
                or addr.is_reserved or str(addr).startswith(('198.18.', '198.19.')))


@lru_cache(maxsize=2)
def _network(epoch):
    # FlClash 会在默认路由上叠加更具体的路由，必须同时指定网卡与该网卡的 DNS。
    match = re.search(r'interface:\s*(en[0-9]+)\s*$', _read('/sbin/route', '-n', 'get', 'default'), re.M)
    if not match:
        raise OSError('无法确认本机物理默认网卡，已暂停外部请求')
    interface = match[1]
    local = _read('/usr/sbin/ipconfig', 'getifaddr', interface)
    servers = _read('/usr/sbin/ipconfig', 'getoption', interface, 'domain_name_server').replace(',', ' ').split()
    dns = tuple(ip for ip in servers if _ipv4(ip))
    if not dns or not _ipv4(local):
        raise OSError('本机网卡或 DNS 不可用，已暂停外部请求')
    return interface, local, dns


def network():
    return _network(int(time.monotonic() // 30))


def _local(host):
    if not isinstance(host, str):
        return False
    if host.lower().rstrip('.') == 'localhost':
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


@lru_cache(maxsize=256)
def _addresses(host, local, dns, epoch):
    if _ipv4(host):
        return [host]
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,252}', host) or re.fullmatch(r'[0-9.]+', host):
        raise OSError('无法确认直连目标')
    for server in dns:
        result = _read('/usr/bin/dig', '-b', local, '@' + server, '+time=2', '+tries=1', '+short', host, 'A')
        addresses = [value for value in result.splitlines() if _ipv4(value)]
        if addresses:
            return addresses
    raise OSError('物理网卡 DNS 未返回可用地址')


def direct_connect(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None,
                   *, all_errors=False, socket_options=(), public_only=False):
    host, port = address
    if _local(host):
        if public_only:
            raise OSError('媒体地址必须为公网地址')
        return _original_connect(address, timeout, source_address)
    interface, local, dns = network()
    errors = []
    for addr in _addresses(host, local, dns, int(time.monotonic() // 30)):
        if public_only and not IPv4Address(addr).is_global:
            raise OSError('媒体地址必须为公网地址')
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            for option in socket_options or ():
                sock.setsockopt(*option)
            # Darwin netinet/in.h 中的 IP_BOUND_IF。仅设置源地址不足以明确出接口。
            _bind_interface(sock, interface)
            sock.bind((local, 0))
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            sock.connect((addr, int(port)))
            source, source_port = sock.getsockname()
            if source != local:
                raise OSError('源地址与物理网卡不一致')
            _observe(_service, interface, source, source_port, addr)
            return sock
        except OSError as error:
            errors.append(error)
            sock.close()
        except BaseException:
            sock.close()
            raise
    if all_errors and sys.version_info >= (3, 11):
        raise ExceptionGroup('直连失败', errors)
    raise errors[-1]


def _install_socket_guards(curl, device, local, service):
    """curl_cffi 0.17 的高层 setopt 不支持任意函数指针，使用同一绑定的底层接口。"""
    from curl_cffi import CurlOpt, ffi, lib

    @ffi.callback("int(void *, int, int)", error=1)
    def bind_socket(_data, fd, _purpose):
        try:
            with socket.fromfd(fd, socket.AF_INET, socket.SOCK_STREAM) as sock:
                _bind_interface(sock, device)
        except OSError:
            return 1
        return 0

    @ffi.callback("int(void *, char *, char *, int, int)", error=1)
    def before_request(_data, peer_ip, local_ip, _peer_port, local_port):
        # libcurl 每次发出 HTTP 请求前调用，也覆盖重定向和复用的连接。
        if not local_ip or not peer_ip or ffi.string(local_ip) != local.encode("ascii"):
            return 1
        peer = ffi.string(peer_ip).decode("ascii")
        if not _ipv4(peer):
            return 1
        _observe(service, device, local, local_port, peer)
        return 0

    # 流式响应在后台线程继续使用该 easy handle，回调必须和实际 handle 同寿命。
    curl._direct_callbacks = bind_socket, before_request
    for opt, callback in ((CurlOpt.SOCKOPTFUNCTION, bind_socket), (CurlOpt.PREREQFUNCTION, before_request)):
        if lib._curl_easy_setopt(curl._curl, opt, callback) != 0:
            raise OSError("当前传输库无法强制绑定物理网卡")


def verify_transport():
    """发布前离线检查当前解释器的 libcurl，某些构建没有 c-ares 支持。"""
    if sys.platform != 'darwin':
        return
    from curl_cffi import Curl, CurlOpt
    handle = Curl()
    try:
        handle.setopt(CurlOpt.DNS_SERVERS, '192.0.2.1')
        handle.setopt(CurlOpt.DNS_INTERFACE, 'en0')
        handle.setopt(CurlOpt.INTERFACE, 'if!en0')
        handle.setopt(CurlOpt.DNS_LOCAL_IP4, '192.0.2.2')
        _install_socket_guards(handle, 'en0', '192.0.2.2', None)
    finally:
        handle.close()


def _configure_curl():
    from curl_cffi import CurlOpt, requests
    from curl_cffi.requests.exceptions import RequestException

    # 在最终 easy handle 上配置，流式请求使用的是克隆后的 handle。
    # 每次复制 curl_options，避免并发访问本机网关时改写其他线程的出站设置。
    setup = requests.session.set_curl_options

    def direct_options(curl, **kwargs):
        host = urlsplit(kwargs["url"]).hostname
        options = dict(kwargs.get("curl_options") or {})
        options.update({CurlOpt.PROXY: "", CurlOpt.NOPROXY: "*"})
        kwargs["curl_options"] = options
        if _local(host):
            options[CurlOpt.INTERFACE] = "if!lo0"
            return setup(curl, **kwargs)
        if not host or ":" in host or (re.fullmatch(r"[0-9.]+", host) and not _ipv4(host)):
            raise RequestException("无法确认直连目标")
        try:
            device, local, dns = network()
            options.update({CurlOpt.INTERFACE: "if!" + device, CurlOpt.DNS_INTERFACE: device,
                            CurlOpt.DNS_LOCAL_IP4: local, CurlOpt.DNS_SERVERS: ",".join(dns),
                            CurlOpt.IPRESOLVE: 1})
            result = setup(curl, **kwargs)
            service = _service
            if service == "workspace" and not host.endswith((".10086.cn", ".cmcc-cs.cn", ".chinamobile.com")):
                service = None
            _install_socket_guards(curl, device, local, service)
            return result
        except OSError as error:
            raise RequestException("无法确认直连网卡，已停止请求") from error

    requests.session.set_curl_options = direct_options

    class DirectSession(requests.Session):
        def __init__(self, *args, **kwargs):
            kwargs.update(trust_env=False, proxy=None, proxies={})
            super().__init__(*args, **kwargs)

        def request(self, method, url, **kwargs):
            kwargs.pop("proxy", None)
            kwargs.pop("proxies", None)
            return super().request(method, url, **kwargs)

    # 在上游 FeatureSession 继承前安装，保留原有任务停止和账号授权检查。
    requests.Session = DirectSession


def install(*, external_script=False, service=None):
    global _service
    if sys.platform != 'darwin' or socket.create_connection is direct_connect:
        return
    if service not in (None, 'app', 'workspace', 'modules', 'activities'):
        raise ValueError('未知服务')
    _service = service
    for name in list(os.environ):
        if name.lower() in {'all_proxy', 'https_proxy', 'http_proxy', 'ftp_proxy'}:
            del os.environ[name]
    os.environ['NO_PROXY'] = os.environ['no_proxy'] = '*'
    if external_script:
        from urllib3.util import connection
        from urllib3.util.timeout import _DEFAULT_TIMEOUT

        def connect(address, timeout=_DEFAULT_TIMEOUT, source_address=None, socket_options=None):
            if timeout is _DEFAULT_TIMEOUT:
                timeout = socket._GLOBAL_DEFAULT_TIMEOUT
            return direct_connect(address, timeout, source_address, socket_options=socket_options)
        connection.create_connection = connect
    else:
        _configure_curl()
    socket.create_connection = direct_connect


if __name__ == '__main__':
    install(external_script=True, service='app')
    sys.argv.pop(0)
    sys.path[0] = os.path.dirname(os.path.abspath(sys.argv[0]))
    runpy.run_path(sys.argv[0], run_name='__main__')
