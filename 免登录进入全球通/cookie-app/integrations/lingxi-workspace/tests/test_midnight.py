from datetime import datetime, timedelta, timezone
from unittest import TestCase
from unittest.mock import patch

from campaign import BEIJING, DEFAULTS, Campaigns, run_burst, send_target, source_exclusion, window
from campaign_records import public_task, run_summary
from engine import Engine
from store import WorkspaceError, now_iso
from test_workspace import MemoryStore


class MidnightTests(TestCase):
    def setUp(self):
        self.owner = "panel"
        self.store = MemoryStore()
        self.engine = Engine(self.store, "fixture")
        self.service = Campaigns(self.engine)
        self.now = datetime(2026, 12, 29, 15, tzinfo=BEIJING)
        self.plan = dict(DEFAULTS, name="跨日", planId="new", accountIds=["ok", "bad", "expired", "copy"],
                         startTime="23:59:57.500", endTime="00:00:02.500", burstCount=6,
                         runDate="2026-12-29", phrase=dict(date="2026-12-29", message="合成测试"))
        for aid, phone in (("ok", "19900000123"), ("bad", "19900000456"),
                           ("expired", "19900000789"), ("copy", "19900000123")):
            self.store.put("account", aid, self.owner, dict(
                phone=phone, phoneMasked=phone[:3] + "****" + phone[-4:], source="sms", cookie="private",
                authCode="fake", appVerifiedAt=now_iso(), verifiedAt=now_iso()),
                state="login_required" if aid == "expired" else "ready")
        self.clock = patch("campaign.local_now", return_value=self.now)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    def test_config_filters_invalid_and_duplicate_sends_one_plan_notice_and_aligns_midnight(self):
        result = self.service.save(self.owner, self.plan)
        self.assertEqual(result["removedAccounts"], 2)
        key = result["savedPlanId"]
        saved = self.service.settings(self.owner, key)
        self.assertEqual(saved["accountIds"], ["ok", "bad"])
        self.service.save(self.owner, saved)
        notice, = self.store.list("notification", self.owner)
        self.assertIn("2026-12-29 23:49:57.500", notice["content"])
        self.assertIn("2026-12-30 00:00:02.500", notice["content"])
        self.assertNotIn("合成测试", notice["content"])
        start, end = window(saved, saved["runDate"])
        for count in range(2, 11):
            targets = [send_target(start.astimezone(timezone.utc), end, i, count, 0) for i in range(count)]
            self.assertEqual(sorted(set(targets)), targets)
            self.assertEqual(targets[0], start)
            self.assertIn(datetime(2026, 12, 30, tzinfo=BEIJING), targets)
            self.assertLess(targets[-1], end)
        self.assertEqual(send_target(start, end, 5, 6, 950), start + timedelta(milliseconds=4750))
        with self.assertRaisesRegex(WorkspaceError, "间隔"):
            self.service.save(self.owner, dict(saved, intervalMs=1000))
        with self.assertRaisesRegex(WorkspaceError, "均有效"):
            self.service.save(self.owner, dict(saved, accountIds=["expired"]))

    def test_cross_midnight_overlap_both_directions_and_week_boundary(self):
        self.service.save(self.owner, self.plan)
        next_plan = dict(self.plan, name="下一天", runDate="2026-12-30",
                         phrase=dict(date="2026-12-30", message="测试"), startTime="00:00:01", endTime="00:00:04")
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, next_plan)
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, dict(next_plan, runDate="", weekdays=[3]))
        self.service.save(self.owner, dict(next_plan, startTime="00:00:02.500"))
        self.service.save(self.owner, dict(next_plan, name="周一", runDate="", weekdays=[1], phrase=self.plan["phrase"]))
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, dict(self.plan, name="周日", runDate="", weekdays=[7]))

    def test_failure_and_missing_preheat_cannot_send_or_recover_at_dispatch(self):
        start, end = window(self.plan, self.plan["runDate"])
        due = datetime.now(BEIJING) + timedelta(minutes=9)
        for aid in ("bad", "ok"):
            self.service.make_task(self.owner, aid, "测试", due, due + timedelta(seconds=5), 1, aid, self.plan["runDate"])
        with patch.object(self.engine, "ensure_token", side_effect=TimeoutError("private")):
            self.assertFalse(self.engine.prepare_task(self.owner, "bad")["prepared"])
        with patch("campaign.local_now", return_value=due), patch.object(self.engine, "ensure_token") as verify, patch("engine.chat") as chat:
            self.assertFalse(self.engine.prepare_task(self.owner, "bad")["prepared"])
            for aid in ("bad", "ok"):
                self.assertEqual(run_burst(self.engine, self.owner, aid)["state"], "failed")
                self.assertNotIn("private", self.store.get("task", aid, self.owner)["lastResult"])
            verify.assert_not_called()
            chat.assert_not_called()

    def test_before_midnight_and_after_restart_one_batch_only_warm_accounts(self):
        key = self.service.save(self.owner, self.plan)["savedPlanId"]
        start, end = window(self.plan, self.plan["runDate"])
        self.service.tick(self.owner, start - timedelta(minutes=9))
        tasks = self.store.list("task", self.owner)
        self.assertEqual(len(tasks), 2)
        for t in tasks:
            self.assertEqual(t["endAt"], end.isoformat())
            self.assertEqual(t["warmupSeconds"], 600)
            if t["accountId"] == "bad":
                t.update(preparationState="failed", warmupFailure={"reason": "请求超时"})
            else:
                t.update(preparationState="ready", preparedAt=now_iso(), preparedFor=t["dueAt"],
                         burstConversations=[self.engine.create_conversation(self.owner, "ok")["id"] for _ in range(6)])
            self.store.put("task", t["id"], self.owner, t, due_at=start, state="scheduled", revision=t["revision"])
        for instant in (start - timedelta(minutes=8), start + timedelta(seconds=3), end):
            Campaigns(self.engine).tick(self.owner, instant)
        warmup, = [n for n in self.store.list("notification", self.owner) if n["id"].startswith("warmup-")]
        self.assertIn("预热通过 1/2", warmup["content"])
        self.assertIn("199****0456 · 请求超时", warmup["content"])
        run, = self.store.list("campaign_run", self.owner)
        self.assertEqual(run["planId"], key)
        def chat(_account, message, before_send):
            before_send()
            yield {"type": "done"}
        with patch("campaign.local_now", return_value=start), patch("campaign.time.sleep"), patch("engine.verify_token"), patch("engine.chat", side_effect=chat) as send:
            for task in tasks:
                state = self.engine.run_task(self.owner, task["id"])["state"]
                self.assertEqual(state, "completed" if task["accountId"] == "ok" else "failed")
            self.assertEqual(send.call_count, 6)
        for moment in (end, end + timedelta(seconds=1)):
            self.service.tick(self.owner, moment)
        self.assertEqual(len(self.store.list("notification", self.owner)), 3)

    def test_long_lead_plan_rechecks_aged_lingxi_timestamp_but_never_assumes_valid(self):
        self.service.save(self.owner, self.plan)
        a = self.store.get("account", "ok", self.owner)
        a["verifiedAt"] = (datetime.now(timezone.utc) - timedelta(hours=30)).isoformat()
        self.store.put("account", "ok", self.owner, a, state="ready", revision=a["revision"])
        self.assertEqual(self.service.valid_accounts(self.owner, ["ok"]), [])
        start, _ = window(self.plan, self.plan["runDate"])
        self.service.tick(self.owner, start - timedelta(minutes=9))
        task, = [t for t in self.store.list("task", self.owner) if t["accountId"] == "ok"]
        self.assertEqual(task["state"], "scheduled")
        with patch("campaign.local_now", return_value=start), patch("engine.chat") as chat:
            self.assertEqual(run_burst(self.engine, self.owner, task["id"])["state"], "failed")
            chat.assert_not_called()

    def test_updated_same_number_is_used_at_preheat_without_editing_plan(self):
        key = self.service.save(self.owner, dict(self.plan, accountIds=["ok"]))["savedPlanId"]
        old = self.store.get("account", "ok", self.owner)
        old["appVerifiedAt"] = None
        self.store.put("account", "ok", self.owner, old, state="app_ready", revision=old["revision"])
        new = self.store.get("account", "copy", self.owner)
        new.update(sourceUpdatedAt=now_iso(), appVerifiedAt=now_iso(), verifiedAt=now_iso())
        self.store.put("account", "copy", self.owner, new, state="ready", revision=new["revision"])
        # 同掩码不同号码、其他租户、以及只通过 App 核验的更新都不能当成有效的同号双授权。
        self.store.put("account", "collision", self.owner,
                       dict(new, phone="19911110123", sourceUpdatedAt=now_iso(),
                            appVerifiedAt=now_iso(), verifiedAt=now_iso()), state="ready")
        self.store.put("account", "foreign", "other-owner", dict(new, sourceUpdatedAt=now_iso()), state="ready")
        self.store.put("account", "pending", self.owner,
                       dict(new, sourceUpdatedAt=now_iso(), appVerifiedAt=now_iso(), verifiedAt=None), state="app_ready")
        self.assertEqual(self.service.valid_accounts(self.owner, ["ok", "copy"]), ["copy"])
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, dict(self.plan, name="同号重叠", accountIds=["copy"]))
        start, _ = window(self.plan, self.plan["runDate"])
        self.service.tick(self.owner, start - timedelta(minutes=10))
        self.service.tick(self.owner, start - timedelta(minutes=9))
        tasks = self.store.list("task", self.owner)
        self.assertEqual(len(tasks), 2)
        self.assertEqual({t["accountId"] for t in tasks}, {"copy"})
        self.assertEqual(self.service.settings(self.owner, key)["accountIds"], ["ok"])
        old = self.store.get("account", "ok", self.owner)
        self.store.put("account", "ok", self.owner, old, state="disabled", revision=old["revision"])
        self.assertEqual(self.service.valid_accounts(self.owner, ["ok"]), [])
        del self.store.rows["account", "ok", self.owner]
        self.assertEqual(self.service.valid_accounts(self.owner, ["ok"]), [])

    def test_accounts_revoked_after_save_do_not_enter_dispatch_queue(self):
        self.service.save(self.owner, self.plan)
        start, _ = window(self.plan, self.plan["runDate"])
        for aid in ("ok", "bad"):
            a = self.store.get("account", aid, self.owner)
            self.store.put("account", aid, self.owner, a, state="disabled", revision=a["revision"])
        self.service.tick(self.owner, start - timedelta(minutes=9))
        self.assertTrue(all(t["state"] == "stopped" and not t["dueAt"] for t in self.store.list("task", self.owner)))
        self.assertIn("预热通过 0/2", self.store.list("notification", self.owner)[-1]["content"])
        self.service.tick(self.owner, start)
        self.assertEqual(len(self.store.list("notification", self.owner)), 3)

    def test_app_unconfirmed_skip_is_recorded_once_even_when_lingxi_is_valid(self):
        self.service.save(self.owner, self.plan)
        start, end = window(self.plan, self.plan["runDate"])
        account = self.store.get("account", "bad", self.owner)
        account.pop("appVerifiedAt")
        account = self.store.put("account", "bad", self.owner, account, state="ready", revision=account["revision"])
        self.service.tick(self.owner, start - timedelta(minutes=10))
        auto, = self.store.list("test_run", self.owner)
        self.assertEqual(auto["accountIds"], ["ok"])
        with patch.object(self.engine, "number_pool", wraps=self.engine.number_pool) as pool:
            self.service.tick(self.owner, start - timedelta(minutes=9))
            pool.assert_called_once_with(self.owner)
        tasks = {t["accountId"]: t for t in self.store.list("task", self.owner) if not t.get("isTest")}
        skipped = tasks["bad"]
        self.assertEqual((skipped["state"], skipped["dueAt"], skipped["completedCount"]), ("stopped", None, 0))
        self.assertTrue(skipped["excludedAtWarmup"])
        self.assertEqual(skipped["warmupFailure"]["code"], "NOT_ELIGIBLE")
        self.assertEqual(skipped["warmupFailure"]["reason"], "App 登录状态待确认")
        self.assertTrue(public_task(skipped)["excludedAtWarmup"])
        self.assertEqual(public_task(skipped)["lastResult"], "App 登录状态待确认，本轮未发送")
        summary = run_summary("campaign_run", {"id": "batch", "taskIds": ["a", "b"]},
                              {"a": "completed", "b": skipped["state"]})
        self.assertEqual((summary["successCount"], summary["stoppedCount"]), (1, 1))
        self.assertNotIn("preparationFailure", skipped)
        # 后续更新不能改写本轮跳过原因，也不能触发补发。
        account["appVerifiedAt"] = now_iso()
        self.store.put("account", "bad", self.owner, account, state="ready", revision=account["revision"])
        ok = tasks["ok"]
        ok.update(preparationState="ready", preparedAt=now_iso(), preparedFor=ok["dueAt"],
                  burstConversations=["c"] * ok["burstCount"])
        ok = self.store.put("task", ok["id"], self.owner, ok, state="scheduled", due_at=start, revision=ok["revision"])
        self.service.tick(self.owner, start - timedelta(minutes=8))
        self.store.put("task", ok["id"], self.owner, ok, state="completed", revision=ok["revision"])
        self.service.tick(self.owner, end)
        self.assertEqual(self.store.get("task", skipped["id"], self.owner), skipped)
        notices = self.store.list("notification", self.owner)
        warmup, = [n["content"] for n in notices if n["id"].startswith("warmup-")]
        result, = [n["content"] for n in notices if n["id"].startswith("weekly-")]
        self.assertIn("预热通过 1/2 · 跳过 1", warmup)
        self.assertIn("199****0456 · App 登录状态待确认", warmup)
        self.assertIn("App 登录状态待确认，本轮未发送", result)
        for secret in ("19900000456", "private", "fake"):
            self.assertNotIn(secret, warmup + result)

    def test_preheat_distinguishes_duplicate_unavailable_and_login_failures(self):
        reasons = {}
        selected = self.service.valid_accounts(self.owner, ["ok", "copy", "expired", "absent"],
                                               preheat=True, exclusions=reasons)
        self.assertEqual(selected, ["ok"])
        self.assertEqual(reasons, {"copy": "同一号码已选其他来源", "expired": "灵犀授权未通过",
                                   "absent": "计划所选来源不可用"})

    def test_editor_and_preheat_share_source_check_except_aged_lingxi_proof(self):
        source = dict(health="valid", lingxi="valid", state="ready")
        for preheat in (False, True):
            self.assertIsNone(source_exclusion(source, preheat=preheat))
            self.assertEqual(source_exclusion(dict(source, health="login_required"), preheat=preheat), "App 需重新登录")
            self.assertEqual(source_exclusion(dict(source, state="app_ready"), preheat=preheat), "计划所选来源尚未就绪")
            self.assertEqual(source_exclusion(dict(source, lingxi="login_required"), preheat=preheat), "灵犀授权未通过")
        source["lingxi"] = "unconfirmed"
        self.assertEqual(source_exclusion(source), "灵犀授权待确认")
        self.assertIsNone(source_exclusion(source, preheat=True))

    def test_midnight_prepares_previous_night_and_edit_cancels_future_batch(self):
        plan = dict(self.plan, runDate="2026-12-30", phrase=dict(date="2026-12-30", message="次日"),
                    startTime="00:00:00", endTime="00:00:05")
        key = self.service.save(self.owner, plan)["savedPlanId"]
        before = self.now.replace(hour=23, minute=52)
        self.service.tick(self.owner, before)
        self.assertEqual({t["campaignDate"] for t in self.store.list("task", self.owner)}, {"2026-12-30"})
        self.service.save(self.owner, dict(self.service.settings(self.owner, key), startTime="00:00:01"))
        self.assertTrue(all(t["state"] == "stopped" for t in self.store.list("task", self.owner)))
