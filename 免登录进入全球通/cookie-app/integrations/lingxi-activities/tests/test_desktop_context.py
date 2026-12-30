"""Concurrent desktop workers share V8 initialization, never a JS context."""
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import test_integration  # Configure workspace/vendor paths as in the other integration tests.
from member_benefits_risk_runtime import run_dfp, run_wheel


class DesktopContextTests(unittest.TestCase):
    def test_desktop_context_creation_is_serial_but_context_use_is_independent(self):
        start = threading.Barrier(4, timeout=5)
        use = threading.Barrier(4, timeout=5)
        lifecycle = threading.Lock()
        collisions = []
        closed = []

        class ContextReady(Exception):
            pass

        def native_call():
            if not lifecycle.acquire(blocking=False):
                collisions.append(True)
                return
            try:
                time.sleep(0.02)  # Native operations release the GIL.
            finally:
                lifecycle.release()

        class FakeContext:
            def __init__(self):
                native_call()

            def close(self):
                native_call()
                closed.append(self)

            def set_hard_memory_limit(self, limit):
                use.wait()
                raise ContextReady

        def worker(i):
            start.wait()
            with self.assertRaises(ContextReady):
                if i % 2:
                    run_dfp(mock_server=True, state_path=Path(tmp) / str(i))
                else:
                    run_wheel("t" * 36, mock_gettoken=True)

        with tempfile.TemporaryDirectory() as tmp, patch("member_benefits_risk_runtime.MiniRacer", FakeContext):
            with ThreadPoolExecutor(max_workers=4) as executor:
                list(executor.map(worker, range(4)))
        self.assertEqual(collisions, [])
        self.assertEqual(len(closed), 4)
        self.assertEqual(len(set(closed)), 4)
