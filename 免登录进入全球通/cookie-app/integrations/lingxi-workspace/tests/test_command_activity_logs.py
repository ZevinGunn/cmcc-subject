from copy import deepcopy
from unittest import TestCase

from test_campaign_records import HistoryStore
from command_activity_logs import command_activity_logs
from engine import Engine


class CommandActivityLogsTests(TestCase):
    def setUp(self):
        self.store = HistoryStore()
        self.engine = Engine(self.store, "fixture")
        for aid, phone in (("source-a", "19900001234"), ("source-b", "19911111234")):
            self.store.put("account", aid, "panel", {"phone": phone, "authCode": "private"})
        self.due = "2026-12-29T15:59:57.500+00:00"

    def task(self, tid, state, aid="source-a", **fields):
        data = dict(accountId=aid, kind="burst", lastScheduledAt=self.due, lastResult="private",
                    message="private", burstCount=6, **fields)
        self.store.put("task", tid, "panel", data, account_id=aid, state=state)

    def logs(self, **args):
        return command_activity_logs(self.engine, "panel", "test-scope", args)

    def test_receipts_across_midnight_are_not_proof_of_a_prize(self):
        self.task("private-task", "unknown", preparedAt="2026-12-29T15:52:00Z", preparedFor=self.due,
                  burstResults=[
                      dict(number=1, state="completed", sentAt=self.due, output="口令正确！private",
                           finishedAt="2026-12-29T15:59:59.100Z", conversationId="private"),
                      dict(number=2, state="completed", output="口令错误。private", finishedAt="2026-12-29T16:00:01Z"),
                      dict(number=3, state="completed", output="private", finishedAt="2026-12-29T16:00:02Z"),
                      dict(number=4, state="failed", sentAt=self.due, error="private"),
                      dict(number=5, state="unknown", firstReplyAt="2026-12-29T16:00:02Z", error="private"),
                      dict(number=6, state="missed", error="private"),
                  ])
        before = deepcopy(self.store.rows)
        warmup, valid, invalid, normal, failed, partial, missed = self.logs()
        self.assertEqual(before, self.store.rows)
        self.assertEqual((warmup["state"], warmup["taskKind"]), ("done", "预热核验"))
        self.assertEqual((valid["durationMs"], valid["sequence"], valid["state"]), (1600, 1, "done"))
        self.assertIn("未核对奖励", valid["detail"])
        self.assertEqual(valid["batch"], "2026-12-29T23:59:57.500+08:00")
        self.assertEqual(invalid["state"], "failed")
        self.assertEqual(invalid["at"], "2026-12-30T00:00:01+08:00")
        self.assertEqual(normal["state"], "unknown")
        self.assertTrue(failed["submitted"])
        self.assertEqual(failed["state"], "unknown")
        self.assertIn("部分回复", partial["detail"])
        self.assertFalse(missed["submitted"])
        self.assertNotIn("private", str(self.logs()))
        self.assertNotIn("19900001234", str(self.logs()))
        self.assertIn(normal, self.logs(day="2026-12-30"))
        self.assertNotIn(valid, self.logs(day="2026-12-30"))

    def test_same_mask_ownership_and_history(self):
        self.task("a", "completed", isTest=True, testRunId="auto-private")
        self.task("b", "completed", "source-b")
        self.task("c", "completed", "removed")
        self.task("d", "scheduled")
        self.store.put("prize_query", "private", "panel", {"taskIds": ["b"]})
        self.store.put("task", "direct", "panel", dict(kind="regular", accountId="source-a"), state="completed")
        self.store.put("task", "foreign", "other", dict(kind="burst", accountId="source-a"), state="completed")
        rows = self.logs(phone="1234")
        self.assertEqual({r["taskKind"] for r in rows}, {"预热测试", "奖品查询"})
        self.assertEqual({r["phoneMasked"] for r in rows}, {"199****1234"})
        self.assertEqual(len({r["id"] for r in rows}), 2)
        self.assertTrue(all(r["state"] == "unknown" and "submitted" not in r for r in rows))
        self.assertEqual(self.logs(phone="12"), [])
        self.assertEqual(len(self.logs()), 3)
        self.assertNotIn("removed", str(self.logs()))

    def test_old_attempts_without_sequence_are_not_merged_or_fabricated(self):
        self.task("legacy", "completed", burstResults=[
            dict(state="completed", finishedAt="2026-12-29T15:59:59Z"),
            dict(state="completed", finishedAt="2026-12-29T16:00:01Z")])
        first, second = self.logs()
        self.assertNotEqual(first["id"], second["id"])
        self.assertNotIn("sequence", second)
        self.assertEqual([second], self.logs(day="2026-12-30"))

    def test_rejected_and_failure_are_not_counted_as_submissions(self):
        self.task("excluded", "stopped", excludedAtWarmup=True,
                  warmupFailure={"code": "NOT_ELIGIBLE", "reason": "同一号码已选其他来源", "at": self.due})
        self.task("bad-token", "failed", preparationFailure={"code": "LINGXI_AUTH", "reason": "private"})
        self.task("other", "failed", preparationFailure={"code": "private", "reason": "private"})
        rows = self.logs()
        self.assertEqual(len(rows), 3)
        self.assertEqual({r["state"] for r in rows}, {"auth", "skipped", "failed"})
        self.assertIn("同一号码已选其他来源", str(rows))
        self.assertNotIn("private", str(rows))
        self.assertTrue(all(not r["submitted"] for r in rows))

    def test_scheduled_chats_and_warmup_completion_are_distinct(self):
        self.store.put("task", "regular", "panel", dict(accountId="source-a", attempts=[
            dict(sentAt=self.due, finishedAt=self.due, number=1, state="completed")]), state="completed")
        values = dict(preparedFor=self.due, preparedAt=self.due, lastStartedAt=self.due)
        self.task("old", "completed", **values)
        self.task("new", "completed", warmupCompletedAt="2026-12-29T15:49:57Z", **values)
        ordinary = self.logs(slug="lingxi-tasks")
        self.assertEqual(len(ordinary), 1)
        self.assertEqual(ordinary[0]["taskKind"], "定时发送")
        logs = self.logs()
        self.assertEqual([r["at"] for r in logs if r["taskKind"] == "预热核验"], ["2026-12-29T23:49:57+08:00"])
        self.assertTrue(any(r["taskKind"] == "发送前核验" for r in logs))
