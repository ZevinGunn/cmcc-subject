"""Server-side scheduled workers: one sequential retry loop per independent account."""
from __future__ import annotations

import copy
import logging
import random
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

from .accounts import atomic_json
from .cmcc import ActivityError, SHANGHAI, parse_server_time
from feature_runtime import feature_running

ACTIVE = {'preparing', 'armed', 'running', 'cancelling'}
QUICK_CHECK_LIMIT = 20
RETRY_DELAY_SECONDS = 60
LOGIN_REQUIRED_MESSAGE = '共享账号需要恢复登录，恢复后自动加入周三领取。'
LOGIN_RECOVERED_MESSAGE = '共享账号已登录，已自动加入周三领取；每周三 07:55 准备，08:00 开始领取。'
COUPON_SCHEDULE_MESSAGE = '每周三 07:50 预热，07:59:59.200～08:00:02.000 并发领取，每号最多 20 次'
COUPON_LEAD_SECONDS = 0.8
COUPON_END_SECONDS = 2
COUPON_INTERVAL_SECONDS = 0.2
COUPON_MAX_ATTEMPTS = 20
# These responses require a user action; retries must not attempt to get past them.
ACTION_REQUIRED = {'GOTO_LOGIN', 'LOGIN_REQUIRED', 'BROWSER_MISSING', 'BROWSER_CLOSED',
                   '160030', '160019', 'CSRF_REJECTED', 'APP_LOGIN_REQUIRED', 'APP_SSO_REJECTED',
                   'DEVICE_AUTH_FAILED'}


def retry_policy(data):
    try:
        low, high = float(data.get('interval_min', 0.2)), float(data.get('interval_max', 1))
        count = data.get('max_attempts', 20)
        if (isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 20
                or not 0.2 <= low <= high <= 1):
            raise ValueError
    except (TypeError, ValueError, OverflowError):
        raise ActivityError('重试间隔须在 0.2～1 秒内，提交次数须为 1～20 的整数', 'INVALID_RETRY_POLICY')
    return {'interval_min': low, 'interval_max': high, 'max_attempts': count}


class ClaimScheduler:
    def __init__(self, manager, storage=None, *, now=None, rng=None):
        self.manager = manager
        self.storage = Path(storage) if storage else None
        self.now = now or (lambda: datetime.now(SHANGHAI))
        self.rng = rng or random.SystemRandom()
        self.lock = threading.RLock()
        self.jobs = {}
        self.workers = {}
        self.cancellations = {}
        self.shutdown_event = threading.Event()
        self.wake = threading.Event()
        self.thread = None
        self.load_error = ''
        self.shared_accounts = None
        self.ensure_shared_account = None
        self.prepare_account = None
        self.daily = None
        self.daily_enabled = True
        self.until_coupon = False
        self.preparation_observer = None
        self.completion_observer = None
        self.tick_observer = None
        self.diagnostic_observer = None
        self.diagnostic_runs = {}
        self.diagnostic_accounts = set()
        self.plan_controller = None
        self._load()

    def configure_automatic(self, accounts, ensure_account, prepare_account=None):
        self.shared_accounts, self.ensure_shared_account, self.prepare_account = accounts, ensure_account, prepare_account

    def _sync_automatic(self):
        if self.plan_controller is not None and self.plan_controller.configured:
            return
        if self.shared_accounts is None or self.load_error:
            return
        current = self.now()
        target = current.replace(hour=8, minute=0, second=0, microsecond=0)
        target += timedelta(days=(2-current.weekday()) % 7)
        week = target.date().isoformat()
        shared = self.shared_accounts()
        known = {a['id'] for a in shared}
        by_id = {a['id']:a for a in shared}
        changed = False
        with self.lock:
            for account_id, job in list(self.jobs.items()):
                account = self.manager.get(account_id)
                if account_id in self.workers or account_id in self.diagnostic_accounts:
                    continue
                if account.pool_login_id not in known and account_id not in self.workers:
                    self.jobs.pop(account_id)
                    changed = True
                elif account_id not in self.workers and by_id[account.pool_login_id]['status'] != 'active' and not job.get('blocked_login'):
                    job.update(managed=True, enabled=False, next_run_at=None, state='failed', blocked_login=True,
                               attempt_status=by_id[account.pool_login_id]['status'],
                               message=LOGIN_REQUIRED_MESSAGE, updated_at=current.isoformat())
                    changed = True
            for item in shared:
                if item['status'] != 'active':
                    continue
                account = self.ensure_shared_account(item)
                if self.plan_controller is not None and self.plan_controller.managed:
                    continue  # Keep the account mapping and history, never rebuild fixed jobs.
                if account.id in self.workers or account.id in self.diagnostic_accounts:
                    continue
                job = self.jobs.get(account.id)
                if job is None:
                    self.jobs[account.id] = {'account_id':account.id, 'managed':True,
                        'enabled':True, 'state':'waiting', 'run_at':target.isoformat(),
                        'next_run_at':target.isoformat(), 'weekly':True, 'immediate':False,
                        **retry_policy({'interval_min': COUPON_INTERVAL_SECONDS, 'interval_max': COUPON_INTERVAL_SECONDS} if self.until_coupon else {}),
                        'until_coupon': self.until_coupon, 'window_version': 1 if self.until_coupon else None,
                        'attempts':0, 'submissions':0, 'history':[], 'result':None,
                        'message': (COUPON_SCHEDULE_MESSAGE if self.until_coupon
                                    else '每周三 07:55 自动准备，08:00 开始领取'), 'updated_at':current.isoformat()}
                    changed = True
                    continue
                if self.until_coupon and (not job.get('until_coupon') or job.get('window_version') != 1):
                    job.update(until_coupon=True, interval_min=COUPON_INTERVAL_SECONDS,
                               interval_max=COUPON_INTERVAL_SECONDS, max_attempts=COUPON_MAX_ATTEMPTS,
                               window_version=1)
                    changed = True
                if self.until_coupon and job.get('state') == 'waiting' and job.get('message') in {
                        '每周三 07:55 自动准备，08:00 开始领取', LOGIN_RECOVERED_MESSAGE,
                        '每周三 07:50 预热，07:59:58 开始领取，每 500ms 一轮'}:
                    job['message'] = COUPON_SCHEDULE_MESSAGE
                    changed = True
                if not job.get('managed'):
                    job.update(managed=True, weekly=True, immediate=False)
                    finished = parse_server_time(job.get('finished_at'))
                    if finished and job['state'] in {'success','completed','exhausted'}:
                        job['completed_week'] = finished.date().isoformat()
                    changed = True
                next_at = target+timedelta(days=7) if week in (job.get('completed_week'), job.get('skip_week')) else target
                retry_at = parse_server_time(job.get('retry_at'))
                revision_changed = (job.get('attempt_revision') != item.get('credential_revision', 0)
                                    or job.get('attempt_status') != item['status'])
                blocked = (job.get('failed_week') == week and
                           (job.get('failure_code') == 'DEVICE_AUTH_FAILED' or not revision_changed
                            and (not job.get('retryable') or retry_at is not None and current < retry_at)))
                if blocked:
                    continue
                login_recovered = bool(job.get('blocked_login'))
                stale_login_message = job.get('message') == LOGIN_REQUIRED_MESSAGE
                recovered_failure = (revision_changed and job.get('failure_code') in
                                     {'APP_LOGIN_REQUIRED', 'GOTO_LOGIN', 'LOGIN_REQUIRED'})
                if not job.get('enabled') or job.get('next_run_at') != next_at.isoformat() or login_recovered:
                    job.update(enabled=True, next_run_at=next_at.isoformat(), run_at=next_at.isoformat(),
                               state='waiting', blocked_login=False, updated_at=current.isoformat())
                    changed = True
                if login_recovered or stale_login_message or recovered_failure and job['state'] == 'waiting':
                    job.update(message=(COUPON_SCHEDULE_MESSAGE
                                        if self.until_coupon else LOGIN_RECOVERED_MESSAGE), updated_at=current.isoformat())
                    if recovered_failure:
                        job.pop('failure_code', None)
                    changed = True
            if changed:
                self._save()

    def _load(self):
        if not self.storage or not self.storage.exists():
            return
        import json
        try:
            saved = json.loads(self.storage.read_text('utf-8'))
            self.diagnostic_runs = saved.get('diagnostic_runs', {})
            for run in self.diagnostic_runs.values():
                if run['state'] in {'preparing', 'armed', 'running'}:
                    warmup = run.get('mode') == 'warmup'
                    message = '服务重启，预热中断，未发起领取' if warmup else '服务重启，测试不自动补发'
                    run.update(state='interrupted', message=message, finished_at=self.now().isoformat())
                    for outcome in run['results'].values():
                        if outcome['state'] in ACTIVE:
                            outcome.update(state='interrupted', message=message if warmup else '服务重启，发送结果待确认，不自动补发')
            for job in saved.get('jobs', []):
                self.manager.get(job['account_id'])
                retry_policy(job)
                if job.get('window_reserved') and job.get('state') in ACTIVE:
                    # A crash cannot turn a previously reserved submission budget into new requests.
                    job['budget_exhausted'] = True
                if job.get('state') in {'running', 'cancelling'}:
                    if job.get('managed'):
                        job['uncertain'] = True
                    job.update(state='interrupted', enabled=False, next_run_at=None,
                               message='服务曾在执行中退出，请先查询奖品再重新启用')
                elif job.get('state') in {'preparing', 'armed'}:
                    job['state'] = 'waiting'
                self.jobs[job['account_id']] = job
        except (OSError, ValueError, TypeError, KeyError, ActivityError):
            self.jobs.clear()
            self.load_error = '定时配置读取失败，已保留原文件，请检查 .local/schedules.json'

    def _save(self):
        if self.storage and not self.load_error:
            atomic_json(self.storage, {'jobs': list(self.jobs.values()), 'diagnostic_runs': self.diagnostic_runs},
                        indent=None if self.until_coupon else 2)

    def start(self):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return
            self.thread = threading.Thread(target=self._loop, name='claim-scheduler', daemon=True)
            self.thread.start()

    def stop(self):
        # Waiting jobs stay persisted. In-flight jobs remain interrupted on the next startup.
        self.shutdown_event.set()
        self.wake.set()
        with self.lock:
            for event in self.cancellations.values():
                event.set()

    def snapshots(self):
        with self.lock:
            return copy.deepcopy(self.jobs)

    def sync_automatic(self):
        self._sync_automatic()

    def busy(self, account_id):
        with self.lock:
            return (account_id in self.workers or account_id in self.diagnostic_accounts
                    or self.daily is not None and self.manager.get(account_id).pool_login_id in self.daily.active)

    def diagnostics(self):
        with self.lock:
            return copy.deepcopy(list(self.diagnostic_runs.values())[-10:])

    def start_diagnostic(self, account_ids, mode):
        if mode == 'test' and self.plan_controller is not None and self.plan_controller.managed:
            raise ActivityError('请在计划列表选择需要测试的计划', 'PLAN_MODE_ACTIVE', 409)
        if self.load_error:
            raise ActivityError(self.load_error, 'SCHEDULE_STORAGE_ERROR', 409)
        if mode not in {'warmup', 'test'}:
            raise ActivityError('不支持此测试操作', 'INVALID_REQUEST')
        self._sync_automatic()
        current = self.now()
        target = (current + timedelta(minutes=1)).replace(second=0, microsecond=0) if mode == 'test' else current
        shared = {login['id']: login for login in self.shared_accounts()}
        with self.lock:
            accounts = [self.manager.get(identity) for identity in account_ids]
            if any(self.busy(account.id) for account in accounts):
                raise ActivityError('选中账号有任务正在执行，请结束后再测试', 'JOB_RUNNING', 409)
            if any(shared.get(account.pool_login_id, {}).get('status') != 'active' for account in accounts):
                raise ActivityError('请先恢复选中账号的登录状态', 'APP_LOGIN_REQUIRED', 409)
            # A test must not reserve a session across the real Wednesday preparation window.
            if self.plan_controller is not None and self.plan_controller.managed:
                protected = self.plan_controller.protected_window()
            else:
                weekly_target = current.replace(hour=8, minute=0, second=0, microsecond=0)
                weekly_target += timedelta(days=(2-current.weekday()) % 7)
                protected = (current <= weekly_target + timedelta(seconds=2)
                             and target + timedelta(seconds=3) >= weekly_target - timedelta(minutes=10))
            if protected:
                raise ActivityError('正式周三任务正在预热或即将执行，请在结束后测试', 'WEEKLY_WINDOW_ACTIVE', 409)
            identity = uuid.uuid4().hex
            run = {'id': identity, 'mode': mode, 'state': 'preparing', 'created_at': current.isoformat(),
                   'run_at': target.isoformat(), 'start_at': target.isoformat(),
                   'end_at': (target + timedelta(seconds=30)).isoformat() if mode == 'test' else None,
                   'results': {account.id: {'phone_masked': shared[account.pool_login_id]['phone_masked'],
                       'state': 'preparing', 'message': '等待账号预热', 'submissions': 0} for account in accounts}}
            self.diagnostic_runs[identity] = run
            while len(self.diagnostic_runs) > 10:
                removable = next((key for key, batch in self.diagnostic_runs.items() if batch['state'] not in ACTIVE), None)
                if removable is None:
                    break
                self.diagnostic_runs.pop(removable)
            events = {account.id: threading.Event() for account in accounts}
            self.diagnostic_accounts.update(events)
            self.cancellations.update(events)
            self._save()
            threading.Thread(target=self._diagnostic_worker, args=(identity, accounts, target, events),
                             name=f'wed-{mode}-{identity[:8]}', daemon=True).start()
            return copy.deepcopy(run)

    def _diagnostic_worker(self, identity, accounts, target, events):
        diagnostic = ClaimScheduler(self.manager, now=self.now)
        diagnostic.until_coupon = True
        diagnostic.prepare_account = self.prepare_account
        diagnostic.shared_accounts = self.shared_accounts
        diagnostic.shutdown_event = self.shutdown_event
        with self.lock:
            mode = self.diagnostic_runs[identity]['mode']
        for account in accounts:
            diagnostic.jobs[account.id] = {'account_id': account.id, 'managed': True, 'enabled': True,
                'state': 'waiting', 'run_at': target.isoformat(), 'weekly': False, 'immediate': False,
                'is_test': True, 'warmup_only': mode == 'warmup', 'lead_seconds': 0, 'end_seconds': 30,
                'until_coupon': True, **retry_policy({'max_attempts': 1}), 'attempts': 0, 'submissions': 0, 'history': []}

        def collect(account_id, job):
            with self.lock:
                previous = self.diagnostic_runs[identity]['results'][account_id]
                self.diagnostic_runs[identity]['results'][account_id] = {**previous,
                    **{key: copy.deepcopy(job.get(key)) for key in ('state', 'message', 'submissions', 'history',
                        'last_sent_at', 'last_received_at', 'last_response', 'last_code', 'finished_at', 'result', 'request_records')}}
                self._save()
        diagnostic.completion_observer = collect
        try:
            with ThreadPoolExecutor(max_workers=len(accounts), thread_name_prefix='wed-diagnostic') as pool:
                futures = [pool.submit(diagnostic._worker, account.id, target, events[account.id]) for account in accounts]
                for future in futures:
                    future.result()
        except Exception:
            logging.exception('周三预热或测试批次异常：%s', identity)
        finally:
            with self.lock:
                batch = self.diagnostic_runs[identity]
                for outcome in batch['results'].values():
                    if outcome['state'] in ACTIVE:
                        outcome.update(state='failed', message='测试未完成，请查看服务日志')
                batch.update(state='completed', finished_at=self.now().isoformat())
                for account in accounts:
                    self.diagnostic_accounts.discard(account.id)
                    self.cancellations.pop(account.id, None)
                self._save()
            if self.plan_controller is not None:
                self.plan_controller.archive({**copy.deepcopy(batch), 'name': '一键测试' if mode == 'test' else '一键预热'})
            self.notify_diagnostics()

    def notify_diagnostics(self):
        if self.diagnostic_observer is None:
            return
        with self.lock:
            for batch in self.diagnostic_runs.values():
                if batch['state'] in ACTIVE or batch.get('notified'):
                    continue
                try:
                    self.diagnostic_observer(copy.deepcopy(batch))
                except Exception:
                    logging.exception('周三测试通知入队未完成：%s', batch['id'])
                    continue
                batch['notified'] = True
                self._save()

    def run_now(self, account_ids):
        if self.plan_controller is not None and self.plan_controller.managed:
            raise ActivityError('当前使用计划调度，请在计划列表发起一键测试', 'PLAN_MODE_ACTIVE', 409)
        if self.load_error:
            raise ActivityError(self.load_error, 'SCHEDULE_STORAGE_ERROR', 409)
        current = self.now()
        target = current.replace(hour=8, minute=0, second=0, microsecond=0)
        if current.weekday() != 2 or current < target - timedelta(seconds=COUPON_LEAD_SECONDS if self.until_coupon else 0):
            raise ActivityError('北京时间周三 07:59:59.200 起可手动抢券', 'ROUND_NOT_OPEN', 409)
        if self.until_coupon and current >= target + timedelta(seconds=COUPON_END_SECONDS):
            raise ActivityError('本场发送窗口已结束，可使用一键测试；下周三自动执行', 'CLAIM_WINDOW_ENDED', 409)
        week = target.date().isoformat()
        self._sync_automatic()
        shared = {item['id']: item for item in self.shared_accounts()}
        started, skipped = [], []
        with self.lock:
            for account_id in account_ids:
                account = self.manager.get(account_id)
                login = shared.get(account.pool_login_id)
                job = self.jobs.get(account_id)
                device_failed = (job and job['state'] == 'failed' and job.get('failed_week') == week
                                 and job.get('failure_code') == 'DEVICE_AUTH_FAILED')
                if not login or login['status'] != 'active' or not job:
                    message = '请先恢复共享账号登录'
                elif self.busy(account_id):
                    message = '任务正在处理'
                elif job.get('skip_week') == week:
                    message = '本周任务已停止'
                elif (job.get('completed_week') == week or device_failed) and job['submissions'] >= job['max_attempts']:
                    message = '本场提交额度已用完'
                elif job.get('completed_week') == week and job['state'] != 'exhausted' and not (
                        job['history'] and job['history'][-1]['message'].startswith(f'已达 {job["max_attempts"]} 轮上限：')):
                    message = '本场已有领取结果'
                elif not job['enabled'] and not device_failed:
                    message = job['message']
                else:
                    if job.get('completed_week') == week:
                        job.pop('completed_week')
                    self._update(account_id, state='preparing', enabled=True, next_run_at=target.isoformat(),
                                 message='手动抢券已启动，正在核对本场资格')
                    self._start_worker(account_id, target)
                    started.append(account_id)
                    continue
                skipped.append({'account_id': account_id, 'message': message})
        return {'started': started, 'skipped': skipped}

    def schedule(self, account_ids, data, *, immediate=False):
        if not isinstance(account_ids, list) or not account_ids or len(set(account_ids)) != len(account_ids):
            raise ActivityError('请勾选需要操作的账号', 'INVALID_ACCOUNTS')
        accounts = [self.manager.get(account_id) for account_id in account_ids]
        policy = retry_policy(data)
        weekly = data.get('weekly', False)
        if not isinstance(weekly, bool):
            raise ActivityError('重复设置格式无效', 'INVALID_SCHEDULE')
        target = self.now() if immediate else parse_server_time(data.get('run_at'))
        if target is None or not immediate and (target <= self.now() or target.weekday() != 2):
            raise ActivityError('请选择未来某个周三的执行时间（北京时间）', 'INVALID_SCHEDULE')
        with self.lock:
            if any(account.id in self.workers for account in accounts):
                raise ActivityError('部分账号正在执行，请先停止后再调整', 'JOB_RUNNING', 409)
            for account in accounts:
                self.jobs[account.id] = {'account_id': account.id, 'enabled': True, 'state': 'waiting',
                    'run_at': target.isoformat(), 'next_run_at': target.isoformat(),
                    'weekly': weekly and not immediate, 'immediate': immediate, **policy,
                    'attempts': 0, 'submissions': 0, 'message': '等待执行' if not immediate else '准备立即执行',
                    'history': [], 'result': None, 'updated_at': self.now().isoformat()}
            self._save()
        self.wake.set()
        return {account_id: self.snapshots()[account_id] for account_id in account_ids}

    def cancel(self, account_ids):
        with self.lock:
            for account_id in account_ids:
                self.manager.get(account_id)
                job = self.jobs.get(account_id)
                if not job:
                    continue
                event = self.cancellations.get(account_id)
                if event:
                    event.set()
                if account_id in self.diagnostic_accounts:
                    continue
                job.update(enabled=False, next_run_at=None,
                           state='cancelling' if account_id in self.workers else 'cancelled',
                           message='正在停止；已发送的请求仍会记录结果' if event else '已停止',
                           updated_at=self.now().isoformat())
                if job.get('managed'):
                    current = self.now()
                    job['skip_week'] = (current+timedelta(days=(2-current.weekday()) % 7)).date().isoformat()
            self._save()
        self.wake.set()

    def remove(self, account_id):
        if self.daily is not None and self.manager.get(account_id).pool_login_id in self.daily.active:
            raise ActivityError('请等待当前打卡完成后再移除账号。','JOB_RUNNING',409)
        self.cancel([account_id])
        with self.lock:
            if account_id in self.workers:
                raise ActivityError('请等待账号任务停止后再移除', 'JOB_RUNNING', 409)
            self.jobs.pop(account_id, None)
            if self.daily is not None:self.daily.forget(self.manager.get(account_id).pool_login_id)
            self._save()

    def _update(self, account_id, *, message=None, log=False, persist=True, **fields):
        with self.lock:
            job = self.jobs[account_id]
            job.update(fields, updated_at=self.now().isoformat())
            if message is not None:
                job['message'] = message
                if log:
                    job['history'].append({'time': self.now().isoformat(), 'message': message,
                                           'attempt': job['attempts']})
                    job['history'] = job['history'][-45:]
            if persist:
                self._save()

    def _start_worker(self, account_id, target):
        event = threading.Event()
        worker = threading.Thread(target=self._worker, args=(account_id, target, event),
                                  name=f'claim-{account_id[:8]}', daemon=True)
        self.cancellations[account_id] = event
        self.workers[account_id] = worker
        worker.start()

    def tick(self):
        """A deterministic dispatch boundary, also used by tests."""
        if self.plan_controller is not None:
            self.plan_controller.tick()
        managed = self.plan_controller is not None and self.plan_controller.managed
        if not managed:
            self._sync_automatic()
        with self.lock:
            for account_id, job in (() if managed else list(self.jobs.items())):
                if not job.get('enabled') or account_id in self.workers or account_id in self.diagnostic_accounts:
                    continue
                target = parse_server_time(job.get('next_run_at'))
                if target is None:
                    continue
                account = self.manager.get(account_id)
                current = (self.now() if self.until_coupon or not account.client.clock_anchor
                           else account.client.server_now())
                preparation = timedelta(minutes=10 if self.until_coupon else 5) if job.get('managed') else timedelta(seconds=30)
                if (self.until_coupon and job.get('managed')
                        and current >= target + timedelta(seconds=job.get('end_seconds', COUPON_END_SECONDS))):
                    self._finish(account_id, 'missed', '发送窗口已结束，本轮不再预热或补发', current=current)
                    continue
                if current < target-preparation:
                    continue
                if current > target + timedelta(minutes=5) and not job.get('managed'):
                    self._finish(account_id, 'missed', '错过执行时间，请重新预约', current=current)
                    continue
                self._start_worker(account_id, target)
        if self.daily is not None and self.daily_enabled:self.daily.tick()
        if self.tick_observer is not None:self.tick_observer()
        self.notify_diagnostics()

    def _loop(self):
        while not self.shutdown_event.is_set():
            try:
                self.tick()
            except Exception:
                logging.exception('周三充值日调度未完成')
            self.wake.wait(0.1)
            self.wake.clear()

    def _finish(self, account_id, state, message, *, result=None, current=None, error=None):
        with self.lock:
            job = self.jobs[account_id]
            next_at = None
            enabled = bool(job['enabled'] and job['weekly'] and state in {'success', 'exhausted', 'completed', 'missed', 'paused'})
            if enabled:
                current = current or self.now()
                next_at = parse_server_time(job['run_at']) + timedelta(days=7)
                while next_at <= current:
                    next_at += timedelta(days=7)
            if state in {'success', 'completed'}:
                job['uncertain'] = False
            self._update(account_id, state=state, message=message, result=result, log=True,
                         enabled=enabled, next_run_at=next_at.isoformat() if next_at else None,
                         finished_at=self.now().isoformat(), persist=False)
            if job.get('managed'):
                week = parse_server_time(job['run_at']).date().isoformat()
                if state in {'success','exhausted','completed'} or self.until_coupon and state == 'missed':
                    job['completed_week'] = week
                elif state == 'failed':
                    item = next((a for a in self.shared_accounts() if a['id'] == self.manager.get(account_id).pool_login_id), {})
                    job.update(failed_week=week, attempt_revision=item.get('credential_revision', 0),
                               attempt_status=item.get('status'),
                               failure_code=error.code if error is not None else None,
                               retryable=bool(error is not None and error.status != 401
                                   and (not self.until_coupon or self.now() < parse_server_time(job['run_at']) + timedelta(seconds=job.get('end_seconds', COUPON_END_SECONDS)))
                                   and error.code not in ACTION_REQUIRED and error.retryable is not False),
                               retry_at=(self.now()+timedelta(seconds=RETRY_DELAY_SECONDS)).isoformat(),
                               uncertain=self.manager.get(account_id).client.uncertain)
            self._save()
            finished = copy.deepcopy(job) if self.completion_observer is not None else None
        self._observe(self.completion_observer, account_id, finished)
        if self.plan_controller is not None and not job.get('is_test'):
            self.plan_controller.archive_legacy(account_id, copy.deepcopy(job))

    @staticmethod
    def _observe(observer, *arguments):
        if observer is not None:
            try:
                observer(*arguments)
            except Exception:
                logging.exception('周三任务结果写入未完成')

    def _official_outcome(self, account_id, state):
        if state.get('prize') or state.get('rd_status') in {4, 5}:
            self._finish(account_id, 'success', '官方确认本场已领取',
                         result={'prizes': [state['prize']] if state.get('prize') else []})
            return True
        if state.get('rd_status') in {0, 2, 10}:
            self._finish(account_id, 'completed', '官方确认本场已参与或锁定，停止领取')
            return True
        if state.get('rd_status') == 3:
            self.manager.get(account_id).client.uncertain = True
        return False

    def _worker(self, account_id, target, cancellation):
        account = self.manager.get(account_id)
        client = account.client
        is_prepared = False
        try:
            if not feature_running():
                self._finish(account_id, 'paused', '功能已关闭，本轮停止，预约配置已保留')
                return
            job = self.jobs[account_id]
            execution_day = target.date().isoformat()
            history = job['history']
            previous_day = job.get('execution_day') or (history[-1].get('time', '')[:10] if history else '')
            same_run = previous_day == execution_day
            self._update(account_id, state='preparing', execution_day=execution_day,
                         attempts=job['attempts'] if same_run else 0,
                         submissions=job['submissions'] if same_run else 0,
                         uncertain=bool(same_run and job.get('uncertain')), result=None,
                         window_reserved=bool(same_run and job.get('window_reserved')),
                         budget_exhausted=bool(same_run and job.get('budget_exhausted')),
                         **({} if same_run else {key: None for key in ('last_sent_at', 'last_received_at', 'last_response', 'last_code')}),
                         request_records=job.get('request_records', []) if same_run else [],
                         run_at=target.isoformat(), message='检查官方会话、服务器时间和设备标识', log=True)
            if job.get('managed') and self.prepare_account is not None:
                self.prepare_account(account)
            try:
                with client.operation_lock:
                    if account.pool_login_id and (client.mode != 'app' or self.until_coupon):
                        client.renew_app_session()
                    if self.jobs[account_id].get('uncertain'):
                        client.uncertain = True
                    state = client.refresh(automatic=True)
                    self.manager.update(account, state)
            except ActivityError as error:
                if self.until_coupon or error.code in ACTION_REQUIRED or error.status == 401 or error.retryable is False:
                    raise
                self.manager.update(account, error=error)
                state = {'device_ready': False}
                self._update(account_id, message='准备时连接暂时失败，到点后继续检查', log=True)
            if self.until_coupon and not state['device_ready']:
                raise ActivityError('设备标识预热未完成', 'DEVICE_AUTH_FAILED', 409, retryable=False)
            if not state['device_ready']:
                self._update(account_id, message='已准备，等待官方设备标识', log=True)
            if not job.get('is_test') and not job.get('warmup_only') and not self.jobs[account_id]['immediate'] and state.get('start_hour', 8) > target.hour:
                target = target.replace(hour=state['start_hour'], minute=0, second=0, microsecond=0)
                self._update(account_id, run_at=target.isoformat(), next_run_at=target.isoformat(),
                             message=f'该省官方 {state["start_hour"]}:00 开放，按官方时间执行', log=True)
            if self.until_coupon:
                self._update(account_id, preparation_result={'ready': bool(state['device_ready']),
                    'message': '主 App、活动会话及设备标识就绪', 'code': '', 'checkedAt': self.now().isoformat()})
            self._observe(self.preparation_observer, account_id, state, None)
            is_prepared = True
            if job.get('warmup_only'):
                self._finish(account_id, 'completed', '主 App、活动会话及设备标识预热就绪')
                return
            if self.until_coupon and self._official_outcome(account_id, state):
                return
            self._update(account_id, state='armed', message='准备就绪，等待执行时间')
            checked_connection = False
            while not cancellation.is_set() and not self.shutdown_event.is_set() and feature_running():
                clock = self.now() if self.until_coupon else client.server_now()
                remaining = (target - clock).total_seconds() - (job.get('lead_seconds', COUPON_LEAD_SECONDS) if self.until_coupon else 0)
                if remaining <= 0:
                    break
                if self.until_coupon and remaining <= 15 and not checked_connection:
                    is_prepared = False
                    with client.operation_lock:
                        latest = client.refresh()
                        self.manager.update(account, latest)
                    if not latest.get('device_ready'):
                        raise ActivityError('临近开场设备标识不可用', 'DEVICE_AUTH_FAILED', 409, retryable=False)
                    is_prepared = True
                    if self._official_outcome(account_id, latest):
                        return
                    self._update(account_id, window_reserved=True)
                    checked_connection = True
                    continue
                cancellation.wait(min(0.5, remaining))
            if cancellation.is_set() or self.shutdown_event.is_set() or not feature_running():
                self._finish(account_id, 'paused' if not feature_running() else 'cancelled', '功能已关闭' if not feature_running() else '已停止')
                return
            if self.until_coupon:
                self._run_until_coupon(account_id, cancellation)
            else:
                self._run_attempts(account_id, cancellation)
        except ActivityError as error:
            if not is_prepared:
                if self.until_coupon:
                    self._update(account_id, preparation_result={'ready': False, 'message': str(error),
                        'code': error.code, 'checkedAt': self.now().isoformat()})
                self._observe(self.preparation_observer, account_id, None, error)
            self.manager.update(account, error=error)
            self._finish(account_id, 'failed', str(error), error=error)
        except Exception as error:
            logging.exception('周三账号任务异常：%s', account_id)
            if not is_prepared:
                self._observe(self.preparation_observer, account_id, None, ActivityError('预热异常', 'PREPARATION_FAILED', 503))
            self._finish(account_id, 'failed', f'执行异常：{type(error).__name__}，请检查后重新启用')
        finally:
            with self.lock:
                self.workers.pop(account_id, None)
                self.cancellations.pop(account_id, None)

    def _run_until_coupon(self, account_id, cancellation):
        account = self.manager.get(account_id)
        client = account.client
        settings = self.jobs[account_id]
        target = parse_server_time(settings['run_at'])
        deadline = target + timedelta(seconds=settings.get('end_seconds', COUPON_END_SECONDS))
        limit = settings.get('max_attempts', COUPON_MAX_ATTEMPTS)
        # Reserve once before the window; keep disk writes outside the send/response path.
        self._update(account_id, state='running', window_reserved=True, persist=not settings.get('window_reserved'))
        next_send = time.monotonic()
        sent_monotonic = None
        transient = {'160001', '160002', 'UPSTREAM_NETWORK', 'UPSTREAM_HTTP', 'UPSTREAM_FORMAT', 'CLAIM_UNCONFIRMED'}

        def record_submission():
            nonlocal next_send, sent_monotonic
            if cancellation.is_set() or self.shutdown_event.is_set() or not feature_running():
                raise ActivityError('任务已停止', 'CLAIM_CANCELLED', 409, retryable=False)
            job = self.jobs[account_id]
            if self.now() >= deadline or job['submissions'] >= limit:
                raise ActivityError('发送窗口或次数已达上限', 'CLAIM_WINDOW_ENDED', 409, retryable=False)
            sent_monotonic = time.monotonic()
            records = list(job.get('request_records', []))
            records.append({'sequence': job['submissions'] + 1, 'sent_at': self.now().isoformat(),
                            'received_at': None, 'duration_ms': None, 'code': None})
            self._update(account_id, request_records=records, submissions=job['submissions'] + 1, uncertain=True,
                         last_sent_at=self.now().isoformat(), message=f"发起第 {job['submissions'] + 1}/{limit} 次领取", log=True, persist=False)
            next_send = time.monotonic() + COUPON_INTERVAL_SECONDS

        def record_response(code, response):
            from .plans import safe
            records = copy.deepcopy(self.jobs[account_id].get('request_records', []))
            if records and sent_monotonic is not None:
                records[-1].update(received_at=self.now().isoformat(),
                    duration_ms=round((time.monotonic() - sent_monotonic) * 1000, 3), code=str(code), response=safe(response))
                self._update(account_id, request_records=records, persist=False)

        while not cancellation.is_set() and not self.shutdown_event.is_set() and feature_running():
            if self.now() >= deadline or self.jobs[account_id]['submissions'] >= limit or settings.get('budget_exhausted'):
                break
            remaining = max(0, (deadline - self.now()).total_seconds())
            if cancellation.wait(min(remaining, max(0, next_send - time.monotonic()))):
                break
            if self.now() >= deadline:
                break
            next_send = time.monotonic() + COUPON_INTERVAL_SECONDS
            self._update(account_id, state='running', attempts=self.jobs[account_id]['attempts'] + 1, persist=False)
            previous_submissions = self.jobs[account_id]['submissions']
            try:
                with client.operation_lock:
                    response = client.claim_scheduled(before_submit=record_submission)
                if self.jobs[account_id]['submissions'] > previous_submissions:
                    record_response(response.get('code', '0'), response)
                self._update(account_id, last_received_at=self.now().isoformat(), last_response=response['message'], uncertain=False, persist=False)
                self.manager.update(account, {'authenticated': True})
                self._finish(account_id, 'success', response['message'], result=response)
                return
            except ActivityError as error:
                if error.code in {'CLAIM_CANCELLED', 'CLAIM_WINDOW_ENDED'}:
                    break
                has_submitted = self.jobs[account_id]['submissions'] > previous_submissions
                if has_submitted:
                    record_response(error.code, {'code': str(error.code), 'message': str(error), 'http_status': error.status})
                response_fields = {'last_received_at': self.now().isoformat(), 'last_code': error.code,
                                   'last_response': str(error)} if has_submitted else {}
                self._update(account_id, uncertain=client.uncertain, **response_fields,
                             message=str(error), log=True, persist=False)
                if error.code == 'ROUND_COMPLETED':
                    self._finish(account_id, 'completed', str(error), error=error)
                    return
                busy_delay = error.busy_delay
                if (error.code not in transient and busy_delay is None) or error.status in {401, 403, 429} or error.retryable is False:
                    error.retryable = False
                    self._finish(account_id, 'failed', str(error), error=error)
                    return
                delay = busy_delay or error.retry_after
                if delay:
                    next_send = max(next_send, time.monotonic() + delay)
        if cancellation.is_set() or self.shutdown_event.is_set() or not feature_running():
            self._finish(account_id, 'cancelled', '功能已关闭' if not feature_running() else '已停止')
        else:
            job = self.jobs[account_id]
            reason = ('服务曾中断，未确认的发送额度不补发' if job.get('budget_exhausted') else
                      '已达 20 次上限' if job['submissions'] >= limit else '发送窗口已结束')
            self._finish(account_id, 'exhausted', reason + '；' + (job.get('last_response') or '未发起领取请求'))

    def _run_attempts(self, account_id, cancellation):
        account = self.manager.get(account_id)
        client = account.client
        settings = self.snapshots()[account_id]
        limit = settings['max_attempts']
        submissions = settings['submissions']
        attempt = settings['attempts']
        checks_without_submit = 0
        execution_day = parse_server_time(settings['run_at']).date()
        last_message = ''

        def record_submission():
            nonlocal submissions
            if cancellation.is_set() or self.shutdown_event.is_set() or not feature_running():
                raise ActivityError('任务已停止', 'CLAIM_CANCELLED', 409)
            self._update(account_id, submissions=submissions + 1, uncertain=True,
                         message=f'发起第 {submissions + 1}/{limit} 次领取', log=True)
            submissions += 1

        while submissions < limit:
            if cancellation.is_set() or self.shutdown_event.is_set() or not feature_running():
                self._finish(account_id, 'paused' if not feature_running() else 'cancelled', '功能已关闭' if not feature_running() else '已停止')
                return
            if self.now().date() > execution_day:
                self._finish(account_id, 'missed', f'本场领取日期已结束，已发起 {submissions}/{limit} 次领取')
                return
            attempt += 1
            previous_submissions = submissions
            self._update(account_id, state='running', attempts=attempt,
                         message=f'第 {attempt} 轮检查，已发起 {submissions}/{limit} 次领取')
            try:
                with client.operation_lock:
                    result = client.claim(automatic=True, before_submit=record_submission)
                    # Snapshot follows the client, including recovered timeout outcomes.
                    self.manager.update(account, {'authenticated': True})
                self._finish(account_id, 'success', result['message'], result=result)
                return
            except ActivityError as error:
                if error.code == 'CLAIM_CANCELLED':
                    self._finish(account_id, 'paused' if not feature_running() else 'cancelled',
                                 '功能已关闭' if not feature_running() else '已停止')
                    return
                last_message = str(error)
                self.manager.update(account, error=error)
                phase = '提交前检查' if submissions == previous_submissions else '领取提交'
                self._update(account_id, uncertain=client.uncertain,
                             message=f'{phase}：{last_message}', log=True)
                if error.code == 'ROUND_COMPLETED':
                    self._finish(account_id, 'completed', last_message)
                    return
                if error.code in ACTION_REQUIRED or error.status == 401 or error.retryable is False:
                    self._finish(account_id, 'failed', last_message, error=error)
                    return
            if submissions == limit:
                break
            checks_without_submit = checks_without_submit + 1 if submissions == previous_submissions else 0
            interval = self.rng.uniform(settings['interval_min'], settings['interval_max'])
            if checks_without_submit >= QUICK_CHECK_LIMIT:
                interval = RETRY_DELAY_SECONDS
                self._update(account_id, message=f'提交前检查持续未通过，{interval} 秒后继续检查', log=True)
            self._update(account_id, retry_in=round(interval, 3))
            if cancellation.wait(interval):
                self._finish(account_id, 'cancelled', '已停止')
                return
        outcome = '末次领取结果待确认' if self.jobs[account_id].get('uncertain') else last_message or '本场未确认领取成功'
        self._finish(account_id, 'exhausted', f'已达 {limit} 次提交上限：{outcome}')
