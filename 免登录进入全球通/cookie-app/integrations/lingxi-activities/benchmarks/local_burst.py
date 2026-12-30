"""Loopback-only HTTP burst experiment. Uses synthetic accounts, no authentication."""
import asyncio
import collections
import json
import math
import resource
import time


async def run(accounts, per_account):
    active = peak = 0
    arrivals, starts, counts = [], [], collections.Counter()
    gate = asyncio.Event()
    target = 0
    connected = 0
    ready = asyncio.Event()
    connection_limit = asyncio.Semaphore(32)

    async def handle(reader, writer):
        nonlocal active, peak
        entered = False
        try:
            raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 15)
            path = raw.split(b' ')[1].decode()
            account = int(path.split('/')[1])
            arrivals.append((time.perf_counter() - target) * 1000)
            counts[account] += 1
            active += 1
            entered = True
            peak = max(peak, active)
            # Keep requests in flight long enough to observe concurrency.
            await asyncio.sleep(.1)
            writer.write(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}')
            await writer.drain()
        finally:
            if entered:
                active -= 1
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(handle, '127.0.0.1', 0, backlog=8192)
    port = server.sockets[0].getsockname()[1]

    async def request(account):
        nonlocal connected
        writer = None
        try:
            async with connection_limit:
                reader, writer = await asyncio.wait_for(asyncio.open_connection('127.0.0.1', port), 15)
            connected += 1
            if connected == accounts * per_account:
                ready.set()
            await gate.wait()
            starts.append((time.perf_counter() - target) * 1000)
            writer.write(f'GET /{account}/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'.encode())
            await writer.drain()
            response = await asyncio.wait_for(reader.read(), 15)
            return response.startswith(b'HTTP/1.1 200') and response.endswith(b'{}')
        except (OSError, asyncio.TimeoutError):
            return False
        finally:
            if writer:
                writer.close()
                await writer.wait_closed()

    tasks = [asyncio.create_task(request(account)) for account in range(accounts) for _ in range(per_account)]
    await asyncio.wait_for(ready.wait(), 30)
    target = time.perf_counter()
    gate.set()
    results = await asyncio.gather(*tasks)
    elapsed = (time.perf_counter() - target) * 1000
    server.close()
    await server.wait_closed()

    def metrics(values):
        values = sorted(values)
        return {key: round(values[min(len(values)-1, math.ceil(q*len(values))-1)], 2)
                for key, q in [('p50_ms', .5), ('p95_ms', .95), ('max_ms', 1)]} if values else {}

    return {'accounts': accounts, 'requests_per_account': per_account, 'planned': len(tasks),
            'success': sum(results), 'failures': len(results)-sum(results),
            'all_accounts_exact_count': len(counts) == accounts and all(n == per_account for n in counts.values()),
            'peak_in_flight': peak, 'dispatch_offset': metrics(starts),
            'server_receive_offset': metrics(arrivals), 'elapsed_ms': round(elapsed, 2)}


async def main():
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    needed = 16384
    resource.setrlimit(resource.RLIMIT_NOFILE, (max(soft, needed) if hard == resource.RLIM_INFINITY else min(hard, max(soft, needed)), hard))
    reports = [await run(count, 20) for count in (1, 16, 160)]
    print(json.dumps({'scope': '127.0.0.1 only, synthetic accounts', 'rounds': reports}, ensure_ascii=False, indent=2))
    if any(r['failures'] or not r['all_accounts_exact_count'] for r in reports):
        raise SystemExit(1)


if __name__ == '__main__':
    asyncio.run(main())
