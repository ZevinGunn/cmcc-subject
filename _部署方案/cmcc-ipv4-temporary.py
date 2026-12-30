"""macOS 临时直连修复。apply 启用，undo 仅撤销本工具管理的记录。"""
import concurrent.futures
import fcntl
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys

NAMES = [s + '.1008086.xyz' for s in
         'home rights arpu qqtlocal notice notic qqt bmcc bjcmcc contracts contract3 tools project shanxi ct189'.split()]
ADDRESSES = ['104.21.16.1', '104.21.32.1']
BLOCK = ('\n# BEGIN cmcc-temporary-ipv4\n' +
         ''.join(f'{ip} {name}\n' for name in NAMES for ip in ADDRESSES) +
         '# END cmcc-temporary-ipv4\n').encode()


def verify(name):
    result = subprocess.check_output(['/usr/bin/dig', '@192.168.1.1', '+time=2',
                                      '+tries=1', '+short', name, 'A'], timeout=5)
    if set(result.decode().split()) != set(ADDRESSES):
        raise RuntimeError(name + ' 解析已变化，停止写入')
    context = ssl.create_default_context()
    for ip in ADDRESSES:
        with socket.socket(socket.AF_INET) as sock:
            sock.settimeout(8)
            sock.setsockopt(socket.IPPROTO_IP, 25, socket.if_nametoindex('en0'))  # Darwin IP_BOUND_IF
            sock.connect((ip, 443))
            with context.wrap_socket(sock, server_hostname=name) as conn:
                conn.sendall(f'GET / HTTP/1.1\r\nHost: {name}\r\nConnection: close\r\n\r\n'.encode())
                with conn.makefile('rb') as stream:
                    if stream.readline(512).split()[1:2] != [b'200']:
                        raise RuntimeError(name + ' 直连失败')


def update(path, action):
    with path.open('r+b') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        old = stream.read()
        if b'cmcc-temporary-ipv4' in old and old.count(BLOCK) != 1:
            raise RuntimeError('托管段已被修改，保留现状')
        if action == 'undo':
            if BLOCK not in old:
                return
            if not old.endswith(BLOCK):
                raise RuntimeError('托管段后存在其他记录，保留现状')
            stream.truncate(len(old) - len(BLOCK))
        elif action == 'apply':
            if BLOCK in old:
                return
            if b'1008086.xyz' in old.lower():
                raise RuntimeError('已有相关记录，保留现状')
            try:
                stream.write(BLOCK)
                stream.flush()
            except OSError:
                os.ftruncate(stream.fileno(), len(old))
                raise
        else:
            raise ValueError(action)
        os.fsync(stream.fileno())


if __name__ == '__main__':
    if sys.argv[1:] not in (['apply'], ['undo']):
        sys.exit('用法: python3 cmcc-ipv4-temporary.py apply|undo')
    if sys.argv[1] == 'apply':
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            list(pool.map(verify, NAMES))
    update(Path('/etc/hosts'), sys.argv[1])
