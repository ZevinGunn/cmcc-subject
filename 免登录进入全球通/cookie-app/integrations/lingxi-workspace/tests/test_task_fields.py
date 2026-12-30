"""Shared record behavior, including old import paths used by the installed code."""
import unittest
from unittest.mock import Mock

from test_workspace import MemoryStore
from campaign import at_day, clock_text, masked, optional
from engine import preparation_failure
from store import WorkspaceError


class TaskFieldsTest(unittest.TestCase):
    def test_local_day_and_masking(self):
        self.assertEqual(clock_text('2026-12-31T16:00:00+00:00'), '2027-01-01 00:00:00')
        self.assertEqual(at_day('2027-01-01', '00:00:00.005').microsecond, 5000)
        self.assertEqual(clock_text(None), '未记录')
        self.assertEqual(masked('13900000000'), '139****0000')

    def test_optional_only_ignores_absence(self):
        store = Mock(spec=MemoryStore)
        store.get.side_effect = WorkspaceError('missing', 'NOT_FOUND', 404)
        self.assertIsNone(optional(store, 'task', 't', 'owner'))
        store.get.assert_called_once_with('task', 't', 'owner')
        store.get.side_effect = WorkspaceError('forbidden', 'FORBIDDEN', 403)
        with self.assertRaises(WorkspaceError):
            optional(store, 'task', 't', 'owner')

    def test_failure_records_expose_categories_only(self):
        for exc, code in [(TimeoutError('private-data'), 'TIMEOUT'),
                          (WorkspaceError('private-data', 'BUSY', 409), 'BUSY'),
                          (ValueError('private-data'), 'PREPARATION_ERROR')]:
            with self.subTest(code=code):
                record = preparation_failure(exc, 'check')
                self.assertEqual(set(record), {'at', 'code', 'reason', 'stage'})
                self.assertEqual((record['code'], record['stage']), (code, 'check'))
                self.assertNotIn('private-data', str(record))
