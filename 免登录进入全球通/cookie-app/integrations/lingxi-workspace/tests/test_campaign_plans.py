from datetime import datetime, timedelta
from unittest import TestCase
from unittest.mock import patch

from campaign import BEIJING, DEFAULTS, Campaigns, send_target
from engine import Engine
from store import WorkspaceError, now_iso
from test_workspace import MemoryStore


class PlanTests(TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.service = Campaigns(Engine(self.store, "test-key"))
        self.owner, self.aid = "owner", "a" * 32
        self.now = datetime(2026, 12, 15, 9, 58, tzinfo=BEIJING)
        clock = patch("campaign.local_now", return_value=self.now)
        self.clock = clock.start()
        self.addCleanup(clock.stop)
        self.store.put("account", self.aid, self.owner, {"phoneMasked": "199****0001", "source": "sms", "phone": "19900000001", "verifiedAt": now_iso(), "appVerifiedAt": now_iso()}, state="ready")
        self.base = dict(DEFAULTS, enabled=True, accountIds=[self.aid])
        self.store.put("campaign", "weekly", self.owner, self.base)
        self.store.put("phrase", "2026-12-15", self.owner, {"date": "2026-12-15", "message": "甲"})
        self.extra = dict(self.base, name="第二场", planId="new", startTime="10:01:00.100", endTime="10:01:05.100")

    def result_notices(self):
        return [n for n in self.store.list("notification", self.owner) if not n["id"].startswith(("plan-", "warmup-"))]

    def add(self):
        result = self.service.save(self.owner, dict(self.extra, phrase=dict(date="2026-12-15", message="乙")))
        self.assertEqual(result["phrase"]["message"], "甲")
        self.assertEqual(len(result["plans"]), 2)
        return result["savedPlanId"]

    def test_new_plan_defaults_enabled_but_existing_disabled_plan_stays_disabled(self):
        payload = dict(self.extra, phrase=dict(date="2026-12-15", message="新计划"))
        payload.pop("enabled")
        key = self.service.save(self.owner, payload)["savedPlanId"]
        self.assertTrue(self.service.settings(self.owner, key)["enabled"])
        self.service.set_enabled(self.owner, dict(planId=key, enabled=False))
        self.assertFalse(Campaigns(self.service.engine).settings(self.owner, key)["enabled"])
        legacy = {key: value for key, value in self.base.items() if key != "enabled"}
        row = self.store.get("campaign", "weekly", self.owner)
        self.store.put("campaign", "weekly", self.owner, legacy, revision=row["revision"])
        self.assertFalse(self.service.settings(self.owner)["enabled"], "旧版缺少开关字段的计划维持原默认停用")

    def test_switch_stops_only_selected_plans_pending_and_running_tasks(self):
        key = self.add()
        due = self.now.replace(minute=50)
        self.service.tick(self.owner, due)
        self.service.tick(self.owner, self.now)
        tasks = self.store.list("task", self.owner)
        target = next(task for task in tasks if task.get("planId") == "weekly" and not task.get("isTest"))
        self.store.put("task", target["id"], self.owner, dict(target, lastStartedAt=due.isoformat(), burstResults=[{"number":1,"state":"completed"}]),
                       account_id=self.aid, state="running", revision=target["revision"])
        before = self.service.settings(self.owner)["revision"]
        self.service.set_enabled(self.owner, dict(enabled=False, revision=before))
        for task in self.store.list("task", self.owner):
            self.assertEqual(task["state"], "scheduled" if task["planId"] == key else "stopped")
        self.assertEqual(self.service.phrase(self.owner, "2026-12-15")["message"], "甲")
        self.assertTrue(self.service.settings(self.owner, key)["enabled"])
        self.service.tick(self.owner, due)
        with self.assertRaisesRegex(WorkspaceError, "计划已关闭"):
            self.service.test_send_all(self.owner)
        self.service.set_enabled(self.owner, dict(enabled=True))
        self.service.tick(self.owner, self.now)
        self.assertEqual(self.store.get("task", target["id"], self.owner)["state"], "stopped", "已开始的批次不能重放")

    def test_switch_can_stop_with_deleted_account_and_rebuild_only_unstarted_batch(self):
        self.service.tick(self.owner, self.now)
        task, = self.store.list("task", self.owner)
        self.service.set_enabled(self.owner, dict(enabled=False))
        self.service.set_enabled(self.owner, dict(enabled=True))
        self.service.tick(self.owner, self.now)
        self.assertEqual(self.store.get("task", task["id"], self.owner)["state"], "scheduled")
        self.store.rows.pop(("account", self.aid, self.owner))
        self.service.set_enabled(self.owner, dict(enabled=False))
        self.assertEqual(self.store.get("task", task["id"], self.owner)["state"], "stopped")
        with self.assertRaises(WorkspaceError):
            self.service.set_enabled(self.owner, dict(enabled=True))
        self.assertFalse(self.service.settings(self.owner)["enabled"])

    def test_switch_validates_revision_state_and_owner(self):
        for payload in (dict(enabled="false"), dict(enabled=False, revision=999), dict(enabled=False, planId="missing")):
            with self.assertRaises(WorkspaceError):
                self.service.set_enabled(self.owner, payload)
        key = self.add()
        with self.assertRaises(WorkspaceError):
            self.service.set_enabled("other", dict(planId=key, enabled=False))
        self.assertTrue(self.service.settings(self.owner)["enabled"])
        self.service.set_enabled(self.owner, dict(enabled=False))
        revision = self.service.settings(self.owner)["revision"]
        self.service.set_enabled(self.owner, dict(enabled=False, revision=revision))
        self.assertEqual(self.service.settings(self.owner)["revision"], revision)

    def test_switch_http_route_and_stopping_pending_prize_query(self):
        from main import create_app
        client = create_app({"serviceKey":"fixture-service-key"}, self.store, self.service.engine).test_client()
        headers = {"X-Workspace-Service":"fixture-service-key", "X-Workspace-Owner":self.owner}
        query = self.service.query_prizes(self.owner)
        path = '/v1/lingxi/campaign/enabled'
        self.assertEqual(client.post(path, json={"enabled":False}).status_code,401)
        response = client.post(path, headers=headers, json={"enabled":False})
        self.assertEqual(response.status_code,200)
        self.assertFalse(response.json["data"]["settings"]["enabled"])
        self.service.tick(self.owner, self.now)
        self.assertEqual(self.store.get("prize_query", query["runId"], self.owner)["state"],"stopped")
        self.assertEqual(self.store.list("task", self.owner),[])

    def test_automatic_test_exact_boundary_restart_and_formal_plan_unchanged(self):
        before = self.now.replace(minute=49, second=49, microsecond=999999)
        self.service.tick(self.owner, before)
        self.assertEqual(self.store.list("test_run", self.owner), [])
        due = self.now.replace(minute=50)
        self.service.tick(self.owner, due - timedelta(seconds=10))
        Campaigns(self.service.engine).tick(self.owner, due + timedelta(seconds=1))
        run, = self.store.list("test_run", self.owner)
        task, = self.store.list("task", self.owner)
        self.assertEqual(run["scheduledAt"], due.isoformat())
        self.assertEqual(task["dueAt"], due.isoformat())
        self.assertEqual(task["endAt"], (due + timedelta(seconds=10)).isoformat())
        self.assertEqual((task["message"], task["burstCount"], run["automatic"]), ("甲", 1, True))
        self.service.tick(self.owner, self.now)
        formal, = [t for t in self.store.list("task", self.owner) if not t.get("isTest")]
        self.assertEqual((formal["dueAt"], formal["burstCount"]), ("2026-12-15T10:00:00+08:00", 5))
        self.assertEqual(self.service.settings(self.owner)["enabled"], True)
        task["burstResults"] = [dict(state="completed", output="口令正确")]
        self.store.put("task", task["id"], self.owner, task, state="completed", revision=task["revision"])
        formal.update(preparedFor=formal["dueAt"], preparedAt=now_iso(), preparationState="ready",
                      burstConversations=["c"] * 5)
        self.store.put("task", formal["id"], self.owner, formal, state="scheduled",
                       due_at=formal["dueAt"], revision=formal["revision"])
        self.service.tick(self.owner, self.now)
        notice, = self.store.list("notification", self.owner)
        self.assertIn("预热通过 1/1", notice["content"])
        self.assertIn("有效 1", notice["content"])
        self.assertFalse(notice.get("manual", False))

    def test_automatic_test_is_once_per_occurrence_even_if_phrase_changes(self):
        due = self.now.replace(minute=50)
        self.service.tick(self.owner, due)
        self.write("weekly", "新口令")
        self.service.tick(self.owner, due + timedelta(seconds=1))
        self.assertEqual(len(self.store.list("test_run", self.owner)), 1)

    def test_automatic_test_midnight_uses_next_days_phrase_and_milliseconds(self):
        key = self.service.save(self.owner, self.once(startTime="00:00:01.123", endTime="00:00:06.123"))["savedPlanId"]
        due = self.now.replace(hour=23, minute=50, second=1, microsecond=123000)
        self.service.tick(self.owner, due - timedelta(seconds=10, microseconds=1))
        self.assertEqual(self.store.list("test_run", self.owner), [])
        self.service.tick(self.owner, due)
        run, = self.store.list("test_run", self.owner)
        task, = self.store.list("task", self.owner)
        self.assertEqual((run["planId"], run["phraseDate"], task["message"]), (key, "2026-12-16", "单次"))
        self.assertEqual(task["dueAt"], due.isoformat())
        self.service.tick(self.owner, due + timedelta(seconds=1))
        self.assertEqual(len(self.store.list("test_run", self.owner)), 1)

    def test_automatic_test_skips_disabled_wrong_day_and_expired_window(self):
        due = self.now.replace(minute=50)
        self.service.tick(self.owner, due + timedelta(seconds=10))
        self.service.tick(self.owner, due + timedelta(days=1))
        self.assertEqual(self.store.list("test_run", self.owner), [])
        record = self.store.get("campaign", "weekly", self.owner)
        self.store.put("campaign", "weekly", self.owner, dict(record, enabled=False), revision=record["revision"])
        self.service.tick(self.owner, due)
        self.assertEqual(self.store.list("test_run", self.owner), [])

    def test_automatic_test_missing_phrase_is_visible_and_owner_isolated(self):
        due = self.now.replace(minute=50)
        self.store.rows.pop(("phrase", "2026-12-15", self.owner))
        self.service.tick(self.owner, due)
        self.service.tick(self.owner, due)
        self.assertEqual(self.store.list("test_run", self.owner), [])
        notice, = self.store.list("notification", self.owner)
        self.assertIn("自动测试未执行", notice["title"])
        self.assertIn("执行口令", notice["content"])
        self.service.tick("other", due)
        self.assertEqual(self.store.list("test_run", "other"), [])

    def test_automatic_test_conflict_retries_within_window_without_duplicate_manual_test(self):
        due = self.now.replace(minute=50)
        self.clock.return_value = due - timedelta(seconds=1)
        result = self.service.test_send_all(self.owner)
        self.service.tick(self.owner, due)
        self.assertEqual(len(self.store.list("test_run", self.owner)), 1)
        for task in self.store.get_many("task", result["taskIds"], self.owner):
            self.store.put("task", task["id"], self.owner, task, state="completed", revision=task["revision"])
        self.service.tick(self.owner, due + timedelta(seconds=2))
        self.service.tick(self.owner, due + timedelta(seconds=3))
        self.assertEqual(len(self.store.list("test_run", self.owner)), 2)

    def test_automatic_test_batch_write_is_atomic(self):
        original = self.store.put
        def fail_run(**write):
            if write["kind"] == "test_run":
                raise WorkspaceError("合成存储失败", "STORE_FAILURE", 500)
            return original(**write)
        due = self.now.replace(minute=50)
        with patch.object(self.store, "put", side_effect=fail_run), self.assertRaises(WorkspaceError):
            self.service.tick(self.owner, due)
        self.assertEqual(self.store.list("task", self.owner), [])
        self.assertEqual(self.store.list("test_run", self.owner), [])
        self.service.tick(self.owner, due + timedelta(seconds=1))
        self.assertEqual(len(self.store.list("test_run", self.owner)), 1)

    def write(self, key, message):
        return self.service.save_phrase(self.owner, {"date":"2026-12-15", "planId":key, "message":message})

    def test_independent_dispatch_repeat_tick_and_historical_compatibility(self):
        key = self.add()
        self.write(key, "乙")
        self.service.tick(self.owner, self.now)
        Campaigns(self.service.engine).tick(self.owner, self.now)
        tasks = self.store.list("task", self.owner)
        self.assertEqual(len(tasks), 2)
        self.assertEqual({t["planId"]:t["message"] for t in tasks}, {"weekly":"甲", key:"乙"})
        self.assertIn("2026-12-15T10:01:00.100000+08:00", [t["dueAt"] for t in tasks])
        self.assertEqual(len(self.store.list("campaign_run",self.owner)), 2)
        for task in tasks:
            self.store.put("task",task["id"],self.owner,task,state="completed",revision=task["revision"])
        self.service.tick(self.owner, self.now)
        self.write(key, "丙")
        self.service.tick(self.owner, self.now)
        self.assertEqual(len(self.store.list("task",self.owner)), 2)
        self.assertEqual(len(self.result_notices()), 2)

    def test_required_for_creation_and_edit_without_clearing_saved_value(self):
        for invalid in (self.extra, dict(self.extra, phrase=dict(date="2026-12-15",message="  "))):
            with self.assertRaisesRegex(WorkspaceError, "填写执行口令"):
                self.service.save(self.owner, invalid)
        key = self.add()
        with self.assertRaisesRegex(WorkspaceError, "填写执行口令"):
            self.write(key, " ")
        self.assertEqual(self.service.phrase(self.owner,"2026-12-15",key)["message"], "乙")
        self.clock.return_value = self.now + timedelta(days=2)
        self.service.tick(self.owner)
        self.assertFalse(self.result_notices())
        self.assertFalse(self.store.list("task", self.owner))
        self.assertTrue(all(not p["phrase"]["message"] for p in self.service.view(self.owner)["plans"]))

    def test_edit_and_pause_are_scoped(self):
        key = self.add()
        self.write(key, "乙")
        self.service.tick(self.owner,self.now)
        self.write(key, "修改")
        self.service.tick(self.owner,self.now)
        self.assertEqual({t["message"] for t in self.store.list("task",self.owner) if t["state"]=="scheduled"}, {"甲","修改"})
        self.service.save(self.owner,dict(self.extra,planId=key,enabled=False))
        self.assertEqual([t["message"] for t in self.store.list("task",self.owner) if t["state"]=="scheduled"],["甲"])

    def test_conflicts_unauthorized_and_stale_revision(self):
        key = self.add()
        for data in [dict(self.base,planId="new",name="冲突"),
                     dict(self.extra,name="第二场",enabled=False),
                     dict(self.extra,planId=key,revision=0),
                     dict(self.extra,planId="bad"), dict(self.extra,name=" ")]:
            with self.assertRaises(WorkspaceError):
                self.service.save(self.owner,data)
        with self.assertRaises(WorkspaceError):
            self.service.save_phrase("other",dict(planId=key,date="2026-12-15",message="拒绝"))
        self.write(key,"保存")
        with self.assertRaises(WorkspaceError):
            self.service.save_phrase(self.owner,dict(planId=key,date="2026-12-15",message="旧草稿",revision=0))

    def test_selected_plan_manual_operations(self):
        key = self.add()
        with self.assertRaises(WorkspaceError):
            self.service.test_send_all(self.owner, {"planId":key, "phraseRevision":0})
        self.write(key,"乙")
        r = self.service.test_send_all(self.owner, {"planId":key})
        self.assertEqual(self.store.get("task",r["taskIds"][0],self.owner)["message"],"乙")
        q = self.service.query_prizes(self.owner, {"planId":key})
        self.assertEqual(self.store.get("prize_query",q["runId"],self.owner)["message"],"乙")

    def test_pause_during_warmup_does_not_consume_notification(self):
        self.service.tick(self.owner, self.now)
        self.service.save(self.owner, dict(self.base, enabled=False))
        self.service.tick(self.owner, self.now)
        self.assertFalse(self.store.list("notification", self.owner))
        self.service.save(self.owner, self.base)
        self.service.tick(self.owner, self.now)
        task, = self.store.list("task", self.owner)
        self.assertEqual(task["state"], "scheduled")
        task["lastResult"] = "已收到回复"
        self.store.put("task", task["id"], self.owner, task, state="completed", revision=task["revision"])
        for _ in range(2):
            self.service.tick(self.owner, self.now)
        notice, = self.result_notices()
        self.assertIn("已收到回复", notice["content"])

    def once(self, date="2026-12-16", **options):
        return dict(self.extra, **dict(dict(runDate=date, intervalMs=900,
                    phrase=dict(date=date, message="单次", revision=0)), **options))

    def test_once_only_on_target_date_even_after_restart(self):
        saved = self.service.save(self.owner, self.once())
        key = saved["savedPlanId"]
        self.assertEqual(saved["plans"][1]["phrase"]["message"], "单次")
        with self.assertRaises(WorkspaceError):
            self.service.query_prizes(self.owner, {"planId": key})
        for offset, expected in ((0, 0), (1, 1), (1, 1), (8, 1)):
            self.clock.return_value = self.now + timedelta(days=offset)
            Campaigns(self.service.engine).tick(self.owner)
            tasks = [t for t in self.store.list("task", self.owner) if t["planId"] == key]
            self.assertEqual(len(tasks), expected)
        self.assertEqual((tasks[0]["campaignDate"], tasks[0]["intervalMs"], tasks[0]["message"]),
                         ("2026-12-16", 900, "单次"))
        self.assertEqual(tasks[0]["dueAt"], "2026-12-16T10:01:00.100000+08:00")

    def test_once_overlap_checks_actual_day(self):
        for day in ("2026-12-15", "2026-12-17"):
            with self.assertRaisesRegex(WorkspaceError, "重叠"):
                self.service.save(self.owner, dict(self.once(day), startTime=self.base["startTime"], endTime=self.base["endTime"]))
        self.service.save(self.owner, self.once())
        self.service.save(self.owner, self.once("2026-12-23", name="另一周"))
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, self.once(name="同一天"))
        with self.assertRaisesRegex(WorkspaceError, "重叠"):
            self.service.save(self.owner, dict(self.extra, name="每周三", weekdays=[3]))

    def test_reject_invalid_date_interval_or_phrase_before_write(self):
        for change in (dict(runDate="2026-12-14"), dict(runDate="2026-02-30"), dict(runDate="2026-1-2"),
                       dict(intervalMs=-1), dict(intervalMs=1250), dict(intervalMs=1.5),
                       dict(phrase=dict(date="2026-12-15", message="误填")), dict(phrase=None)):
            with self.assertRaises(WorkspaceError):
                self.service.save(self.owner, self.once(**change))
        self.assertEqual(len(self.service.plans(self.owner)), 1)
        for interval, offset in ((0, 4000), (1249, 4996)):
            target = send_target(self.now, self.now + timedelta(seconds=5), 4, 5, interval)
            self.assertEqual(target, self.now + timedelta(milliseconds=offset))

    def test_move_date_cancels_prepared_task_and_keeps_phrases_separate(self):
        key = self.service.save(self.owner, self.once("2026-12-15"))["savedPlanId"]
        self.service.tick(self.owner)
        with self.assertRaisesRegex(WorkspaceError, "已被修改"):
            self.service.save(self.owner, self.once("2026-12-15", planId=key, name="旧副本"))
        self.assertEqual(self.service.settings(self.owner, key)["name"], "第二场")
        changed = self.service.save(self.owner, self.once("2027-02-06", planId=key,
            phrase=dict(date="2027-02-06", message="新口令", revision=0)))
        self.assertEqual(changed["plans"][1]["phrase"]["message"], "新口令")
        self.assertEqual(self.service.phrase(self.owner, "2026-12-15", key)["message"], "单次")
        with self.assertRaises(WorkspaceError):
            self.write(key, "串用")
        self.assertEqual([t["state"] for t in self.store.list("task", self.owner) if t["planId"] == key], ["stopped"])

    def test_return_to_previously_configured_date(self):
        key = self.service.save(self.owner, self.once())["savedPlanId"]
        self.service.save(self.owner, self.once("2026-12-18", planId=key))
        target = dict(planId=key, date="2026-12-16")
        with self.assertRaises(WorkspaceError):
            self.service.phrase_for_date("other", target)
        with self.assertRaises(WorkspaceError):
            self.service.phrase_for_date(self.owner, dict(target, date="2026-12-14"))
        saved = self.service.phrase_for_date(self.owner, target)
        self.assertEqual(saved, dict(date="2026-12-16", message="单次", revision=1))
        self.service.save(self.owner, self.once(planId=key, phrase=dict(saved, message="新内容")))
        self.assertEqual(self.service.phrase_for_date(self.owner, target)["message"], "新内容")

    def test_future_plan_test_is_independent_and_only_pushes_once(self):
        row = self.service.save(self.owner, self.once())["plans"][1]
        key = row["planId"]
        for stale in (dict(phraseDate="2026-12-15"), dict(phraseRevision=0), dict(revision=0)):
            with self.assertRaisesRegex(WorkspaceError, "已更新"):
                self.service.test_send_all(self.owner, dict(stale, planId=key))
        accepted = self.service.test_send_all(self.owner, dict(planId=key, phraseDate="2026-12-16", phraseRevision=1,
                                                              revision=1, message="草稿", accountIds=["other"]))
        self.assertEqual(accepted["phraseDate"], "2026-12-16")
        task, = self.store.list("task", self.owner)
        self.assertEqual((task["message"],task["burstCount"],task["accountId"]),("单次",1,self.aid))
        self.assertEqual(task["dueAt"], "2026-12-15T09:59:00+08:00")
        self.assertFalse(self.store.list("campaign_run", self.owner))
        for state, output, expected in (("completed","口令正确","有效"),("completed","口令已过期","无效"),
                                        ("completed","你好","待确认"), ("completed","口令正确吗？","待确认"),
                                        ("completed","如果口令错误，请重试","待确认"), ("failed","口令正确","待确认")):
            task["burstResults"] = [dict(state=state, output=output)]
            task = self.store.put("task",task["id"],self.owner,task,state=state,revision=task["revision"])
            entry = self.service.view(self.owner)["runs"][0]
            self.assertEqual(entry["tasks"][0]["testVerdict"],expected)
        for _ in range(2):
            self.service.tick(self.owner,self.now.replace(hour=11))
        notice, = self.result_notices()
        self.assertIn("第二场",notice["title"])
        self.assertIn("待确认 1",notice["title"])
        self.assertTrue(notice["manual"])

    def test_completed_runs_beyond_page_limit_are_each_reported_once(self):
        for n in range(70):
            tid = str(n)
            self.store.put("task", tid, self.owner, dict(accountId=self.aid,lastResult="未发送"), state="missed")
            self.store.put("campaign_run", tid, self.owner, dict(taskIds=[tid],planName="计划"+tid))
        for _ in range(2):
            self.service.tick(self.owner,self.now.replace(hour=11))
        notices = self.store.list("notification",self.owner)
        self.assertEqual(len(notices),70)
        self.assertEqual(len({n["title"] for n in notices}),70)

    def test_deleted_account_does_not_block_other_results(self):
        self.store.put("test_run", "group", self.owner,
                       dict(taskIds=["first", "deleted"], planName="独立测试"), state="awaiting_report")
        self.store.put("task", "first", self.owner,
                       dict(accountId=self.aid,burstResults=[dict(state="completed", output="您已锁定下期抢先资格")]),
                       state="completed")
        for _ in range(2):
            self.service.tick(self.owner,self.now.replace(hour=11))
        notice, = self.store.list("notification",self.owner)
        self.assertIn("有效 1 · 无效 0 · 待确认 1",notice["title"])
        self.assertIn("199****0001",notice["content"])
        self.assertIn("任务明细已移除",notice["content"])
