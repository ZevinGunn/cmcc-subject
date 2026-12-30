"""One worker per in-flight call, never one worker per retry loop."""
from concurrent.futures import FIRST_COMPLETED, wait
from heapq import heapify, heappop, heappush
from itertools import count
from math import ceil
import time

from feature_runtime import feature_running


def dispatch(pool, candidates, concurrency, attempt, remaining, stop):
    """Offer each ready account one turn. Only an explicit next time schedules another."""
    order = count()
    ready = [(0, next(order), identity, 1) for identity in candidates]
    heapify(ready)
    pending = {}
    while (ready or pending) and not stop.is_set() and feature_running():
        left = remaining()
        if left <= 0:
            break
        while ready and len(pending) < concurrency and ready[0][0] <= time.monotonic():
            _, _, identity, sequence = heappop(ready)
            future = pool.submit(attempt, identity, sequence)
            pending[future] = (identity, sequence)
        timeout = left
        if ready and len(pending) < concurrency:
            timeout = max(0, min(left, ready[0][0] - time.monotonic()))
        if not pending:
            if stop.wait(ceil(timeout * 1_000_000) / 1_000_000):
                break
            continue
        done, _ = wait(pending, timeout=timeout, return_when=FIRST_COMPLETED)
        for future in done:
            identity, sequence = pending.pop(future)
            next_at = future.result()
            if next_at is not None:
                # A cooling account waits in the heap, never in a worker slot.
                heappush(ready, (next_at, next(order), identity, sequence + 1))
    # The executor still collects receipts from already submitted requests. Never
    # offer another turn after shutdown or after the exclusive end of the window.
    for future in pending:
        future.result()
