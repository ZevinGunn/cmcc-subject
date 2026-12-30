"""Selection and persistence policy for the bundled welfare 1.2.0 plugin."""
from copy import deepcopy
from threading import Thread

from core.config import SHANGHAI
from activities.lingxi_welfare.scheduler import TIME_RE, WelfareError, WelfareScheduler
from welfare_client import WorkspaceWelfareClient
from activity_availability import is_available
from welfare_recovery import current_welfare_account


def selection(raw):
    if not isinstance(raw, list) or any(not isinstance(i, str) or not i for i in raw):
        raise WelfareError("账号选择无效。", "BAD_SETTINGS", 400)
    return list(dict.fromkeys(raw))


class WorkspaceScheduler(WelfareScheduler):
    def _run_one(self, aid, row, today):
        marker = current_welfare_account.set(aid)
        try:
            return super()._run_one(aid, row, today)
        finally:
            current_welfare_account.reset(marker)

    def __init__(self, *args, **kwargs):
        kwargs.setdefault('client_factory', WorkspaceWelfareClient)
        super().__init__(*args, **kwargs)

    def _load(self):
        if self.storage is None:
            return
        saved = self.storage.load_activity_data("lingxi-welfare")
        if not isinstance(saved, dict):
            return
        if isinstance(saved.get("records"), dict):
            self.data["records"] = deepcopy(saved["records"])
        try:
            self.data["settings"] = self._validated(saved.get("settings", {}))
        except WelfareError:
            # An invalid stored schedule must not trigger automatic work.
            self.data["settings"]["enabled"] = False
            self._note("计划配置无效，已暂停。请重新保存设置。", "error")

    def _validated(self, payload):
        if not isinstance(payload, dict):
            raise WelfareError("设置参数无效。", "BAD_SETTINGS", 400)
        candidate = deepcopy(self.data["settings"])
        for option in ("enabled", "auto_claim"):
            if option in payload:
                if not isinstance(payload[option], bool):
                    raise WelfareError("开关参数无效。", "BAD_SETTINGS", 400)
                candidate[option] = payload[option]
        if "time" in payload:
            time = payload["time"]
            if not isinstance(time, str) or not TIME_RE.fullmatch(time):
                raise WelfareError("请填写北京时间 HH:MM。", "BAD_TIME", 400)
            candidate["time"] = time
        if "login_ids" in payload:
            candidate["login_ids"] = selection(payload["login_ids"])
        return candidate

    def _commit(self, candidate):
        if self.storage is not None:
            try:
                self.storage.save_activity_data("lingxi-welfare", {**self.data, "settings": candidate})
            except Exception as exc:
                raise WelfareError("设置保存失败，请重试。", "SAVE_FAILED", 503) from exc
        self.data["settings"] = candidate

    def update_settings(self, payload):
        known = {a["id"] for a in self._account_rows()}
        with self.lock:
            candidate = self._validated(payload)
            if "login_ids" in payload and not known.issuperset(candidate["login_ids"]):
                raise WelfareError("账号列表已变化，请刷新后重试。", "BAD_SETTINGS", 400)
            self._commit(candidate)
            return {"ok": True, "settings": deepcopy(candidate)}

    def _effective_ids(self, accounts):
        known = {a["id"] for a in accounts}
        return [i for i in self.data["settings"]["login_ids"] if i in known]

    def _account_rows(self):
        labels = {'active': '可参与', 'degraded': '续期待确认', 'risk_blocked': '需 App 核验',
                  'login_required': '需重新登录'}
        result = []
        for source in self.accounts() if callable(self.accounts) else []:
            if not source.get('id'):
                continue
            eligible = is_available(source)
            status = str(source.get('status') or '')
            label = '可参与' if eligible else labels.get(status, '待验证')
            if not eligible and status == 'active':
                label = '授权待验证'
            result.append({
                'id': str(source['id']), 'name': str(source.get('name') or ''),
                'phone_masked': str(source.get('phone_masked') or ''), 'status': status,
                'source_app': str(source.get('source_app') or ''), 'eligible': eligible,
                'availability_label': label,
                'availability_message': str(source.get('message') or label),
                'checked_at': source.get('checked_at'),
            })
        return result

    def status(self):
        result = super().status()
        result["selection_mode"] = "explicit"
        selected = set(result["settings"]["login_ids"])
        for row in result["accounts"]:
            row["chosen"] = row["id"] in selected
        return result

    def tick(self):
        # Recheck schedule, selection and daily records together before dispatch.
        result = self._dispatch(scheduled=True)
        if result:
            self._note(f"定时打卡已启动，共 {result['started']} 个账号")

    def run(self, *, login_ids=None, force=False, save_selection=False):
        return self._dispatch(login_ids=login_ids, force=force, save_selection=save_selection)

    def _run_one(self, aid, row, today):
        current = next((r for r in self._account_rows() if r['id'] == aid), None)
        if not current or not current['eligible']:
            self._note(f"{row.get('phone_masked', '账号')} 状态已变化，本轮跳过，历史记录保留。", 'warn')
            with self.lock:
                self.running.discard(aid)
            return
        return super()._run_one(aid, row, today)

    def _dispatch(self, *, login_ids=None, force=False, save_selection=False, scheduled=False):
        accounts = self._account_rows()
        by_id = {row["id"]: row for row in accounts}
        with self.lock:
            now = self.now().astimezone(SHANGHAI)
            today = now.strftime("%Y-%m-%d")
            settings = self.data["settings"]
            if scheduled and (not settings["enabled"] or now.strftime("%H:%M") < settings["time"]):
                return
            if self.running or (self.worker_thread and self.worker_thread.is_alive()):
                if scheduled:
                    return
                raise WelfareError("当前已有打卡任务在执行中，请稍候。", "BUSY", 409)
            requested = self._effective_ids(accounts) if login_ids is None else selection(login_ids)
            if not set(requested).issubset(by_id):
                raise WelfareError("账号列表已变化，请刷新后重试。", "BAD_SETTINGS", 400)
            targets = []
            skip_states = {"completed", "already_done"}
            if scheduled:
                skip_states.add("failed")
            for aid in requested:
                record = self.data["records"].get(aid) or {}
                done = record.get("date") == today and record.get("state") in skip_states
                if by_id[aid]["eligible"] and (force or not done):
                    targets.append(aid)
            if not targets:
                if scheduled:
                    return
                raise WelfareError("未勾选有效账号或今日已完成。", "NO_TARGET", 400)
            if save_selection and login_ids is not None:
                self._commit({**self.data["settings"], "login_ids": requested})
            self.stop_event.clear()
            self.running.update(targets)
            self.worker_thread = Thread(target=self._run_batch, args=(targets, by_id, today),
                                        daemon=True, name="lingxi-welfare-worker")
            try:
                self.worker_thread.start()
            except Exception:
                self.running.difference_update(targets)
                raise
        return {"ok": True, "started": len(targets), "login_ids": targets}
