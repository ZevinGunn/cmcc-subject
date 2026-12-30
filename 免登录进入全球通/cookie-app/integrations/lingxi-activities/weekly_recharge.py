"""Bind Wednesday preparation and results to the workspace notification queue."""
import hashlib
import json
import logging
import re
from collections import Counter
from datetime import timedelta
from threading import RLock

from app_login import AppCredentialError, AppLoginError
from engine import Engine
from recharge.cmcc import ActivityError, parse_server_time
from recharge.plans import masked_phone, safe
from recharge.scheduler import COUPON_SCHEDULE_MESSAGE
from store import WorkspaceError


class WeeklyRecharge:
    def __init__(self, runtime, config):
        self.runtime = runtime
        self.scheduler = runtime.app.extensions['recharge_app'].extensions['scheduler']
        self.engine = Engine(runtime.workspace, config['serviceKey'])
        self.lock = RLock()
        self.runs = runtime.storage.load_activity_data('cookie-app-wednesday') or {}
        self.scheduler.until_coupon = True
        self.scheduler.prepare_account = self.prepare
        self.scheduler.verified_recharge_ids = runtime.bridge.verified_recharge_ids
        self.scheduler.recovered_recharge_ids = self.recovered_recharge_ids
        self.scheduler.plan_prepared = self.plan_prepared
        self.scheduler.preparation_observer = self.prepared
        self.scheduler.completion_observer = self.completed
        self.scheduler.tick_observer = self.flush
        self.scheduler.diagnostic_observer = self.diagnostic_completed

    def week(self, account_id=None):
        job = self.scheduler.jobs.get(account_id, {})
        target = parse_server_time(job.get('run_at'))
        if target is None:
            current = self.scheduler.now()
            target = current + timedelta(days=(2-current.weekday()) % 7)
        return target.date().isoformat()

    def run(self, week):
        if week not in self.runs:
            scope = {account['id']: {'phone_masked': account['phone_masked']}
                     for account in self.runtime.app.extensions['unified_logins'].public()}
            self.runs[week] = {'accounts': scope, 'prepared': {}, 'completed': {}}
        return self.runs[week]

    def save(self):
        self.runs = dict(sorted(self.runs.items())[-14:])
        self.runtime.storage.save_activity_data('cookie-app-wednesday', self.runs)

    def recovered_recharge_ids(self, expired):
        bridge = self.runtime.bridge
        bridge.sync()
        changed = [row['id'] for row in self.scheduler.shared_accounts()
                   if row['id'] in expired and row.get('status') == 'active'
                   and row.get('credential_revision', 0) > expired[row['id']]]
        return bridge.verified_recharge_ids(changed) if changed else set()

    def prepare(self, account):
        source_id = None
        try:
            source_id = self.runtime.bridge.sync_one(account.pool_login_id)
            if not source_id:
                raise ActivityError('来源账号不存在', 'APP_LOGIN_REQUIRED', 401, retryable=False)
            self.engine.refresh_app(self.runtime.owner, source_id)
            self.runtime.bridge.sync_one(account.pool_login_id)
        except AppCredentialError as error:
            if source_id and error.login_required:
                # 主 App 刷新失败已写回工作台。立即让本轮调度看到失效，同时保留原始业务错误码。
                try:
                    self.runtime.bridge.sync_one(account.pool_login_id)
                except AppCredentialError:
                    pass
                except Exception as sync_error:
                    logging.warning("预热失效状态同步失败（%s）", type(sync_error).__name__)
            message = ('官方要求风险验证，请在 App 完成验证' if str(error.code) == '214100'
                       else '官方要求重新登录，请在 App 登录后更新缓存' if error.login_required
                       else 'App 暂未完成续期，未换票')
            raise ActivityError(message, str(error.code), 401 if error.login_required else 502,
                                retryable=not error.login_required) from error
        except (AppLoginError, WorkspaceError) as error:
            raise ActivityError('主 App 缓存预热未完成，请查看账号状态', getattr(error, 'code', 'APP_REFRESH_FAILED'),
                                503, retryable=True) from error

    def prepared(self, account_id, state, error):
        account = self.scheduler.manager.get(account_id)
        with self.lock:
            run = self.run(self.week(account_id))
            run['prepared'][account.pool_login_id] = {
                'phone': account.name, 'ready': error is None and bool(state and state.get('device_ready')),
                'message': str(error) if error else '主 App、活动会话及设备标识就绪',
                'code': error.code if error else '', 'checkedAt': self.scheduler.now().isoformat()}
            self.save()

    def completed(self, account_id, job):
        account = self.scheduler.manager.get(account_id)
        with self.lock:
            run = self.run(self.week(account_id))
            if job['state'] == 'failed' and job.get('retryable'):
                run['completed'].pop(account.pool_login_id, None)
                self.save()
                return
            run['completed'][account.pool_login_id] = {
                'phone': account.name, 'state': job['state'], 'message': job['message'],
                'submissions': job['submissions'], 'finishedAt': job.get('finished_at'),
                'lastSentAt': job.get('last_sent_at'), 'lastReceivedAt': job.get('last_received_at'),
                'prizes': (job.get('result') or {}).get('prizes', [])}
            self.save()

    def enqueue(self, identity, title, content, *, manual=False):
        store, owner = self.runtime.workspace, self.runtime.owner
        with store.lock('notification:' + identity + ':' + owner):
            try:
                store.get('notification', identity, owner)
                return
            except WorkspaceError as error:
                if error.status != 404:
                    raise
            store.put('notification', identity, owner, {'title': title, 'content': content,
                      **({'manual': True} if manual else {})}, state='pending')

    @staticmethod
    def _phone(row):
        return masked_phone(row) or '未关联号码'

    @staticmethod
    def _message(value, limit):
        # Redact the entire field before shortening it, including multi-part headers.
        text = ' '.join(str(value or '未记录').split())
        if re.search(r'(?i)authorization|bearer\s|cookie|token|ticket|secret|password|session[=: ]', text):
            return '敏感信息已隐藏'
        return safe(text)[:limit]

    @staticmethod
    def _outcome(row):
        if row.get('uncertain') or row.get('state') == 'unknown':
            return '待确认'
        if not (row.get('submissions') or row.get('submitted')):
            return '未提交'
        if row.get('state') == 'success':
            return '领取成功'
        if not (row.get('last_received_at') or row.get('lastReceivedAt')):
            return '待确认'
        return '未领取'

    @staticmethod
    def _timestamp(value, *, time_only=False):
        parsed = parse_server_time(value)
        return parsed.strftime('%H:%M:%S' if time_only else '%Y-%m-%d %H:%M:%S') if parsed else '未记录'

    @classmethod
    def response_line(cls, outcome, status):
        message = cls._message(outcome.get('last_response') or outcome.get('message'), 30)
        sent = cls._timestamp(outcome.get('last_sent_at') or outcome.get('lastSentAt'))
        received = cls._timestamp(outcome.get('last_received_at') or outcome.get('lastReceivedAt'))
        code = str(outcome.get('last_code') if outcome.get('last_code') is not None else '')
        suffix = f' · 业务码 {code}' if re.fullmatch(r'\d{1,8}', code) else ''
        return (f"{cls._phone(outcome)} | {sent} | {received} | {message} | "
                f"{status} · {outcome.get('submissions', 0)} 次{suffix}")

    def diagnostic_completed(self, batch):
        title = ('周三话费券一键测试结果' if batch['mode'] == 'test' else
                 '周三话费券计划执行结果' if batch['mode'] == 'plan' else '周三话费券一键预热结果')
        outcomes = batch['results'].values()
        scheduled = self._timestamp(batch.get('run_at') or batch.get('start_at'))
        interrupted = batch.get('state') == 'interrupted'
        if interrupted:
            title = title.removesuffix('结果') + '中断'
            lines = [f"北京时间 · 计划开始 {scheduled} · {len(outcomes)} 个账号",
                     f"中断记录 {self._timestamp(batch.get('finished_at'))} · {self._message(batch.get('message'), 80)}"]
        else:
            lines = [f"北京时间 {scheduled} · {len(outcomes)} 个账号"]
            if batch['mode'] == 'plan' and batch.get('end_at') and batch.get('finished_at'):
                end = self._timestamp(batch['end_at'], time_only=True)
                finished = self._timestamp(batch['finished_at'], time_only=True)
                lines.append(f'计划截止 {end} · 批次结束 {finished} · 共提交 {batch.get("submissions", 0)} 次')
        if batch['mode'] == 'warmup':
            ready = sum(row.get('state') == 'completed' for row in outcomes)
            lines.append(f'预热就绪 {ready}/{len(outcomes)} · 仅预热，未提交领取')
            for row in outcomes:
                status = '就绪' if row.get('state') == 'completed' else '未就绪'
                lines.append(f"{self._phone(row)} | {status} | {self._message(row.get('message'), 80)}")
        else:
            results = [(row, self._outcome(row)) for row in outcomes]
            counts = Counter(status for _, status in results)
            lines.append(' · '.join(f'{key} {counts[key]}' for key in ('领取成功', '未领取', '待确认', '未提交')))
            if interrupted and counts['未提交'] == len(results):
                lines.append('号码 | 未提交原因')
                lines += [f"{self._phone(row)} | {self._message(row.get('message'), 80)}" for row, _ in results]
            else:
                lines.append('号码 | 最后发送 | 最后响应 | 回执摘要 | 结果')
                lines += [self.response_line(row, status) for row, status in results]
        self.enqueue('wed-diagnostic-' + batch['id'], title, '\n'.join(lines), manual=batch['mode'] != 'plan')

    def plan_prepared(self, batch):
        if batch['mode'] not in ('plan', 'test'):
            return
        manual = batch['mode'] == 'test'
        stage = batch.get('warmup_stage') or ('test' if manual else 'initial')
        label = {'initial': '提前 10 分钟预热', 'refresh': '提前 5 分钟再次预热', 'test': '一键测试预热'}[stage]
        outcomes = batch['results'].values()
        ready = sum(bool(row.get('prepared_at')) and row.get('state') == 'armed' for row in outcomes)
        exchanged = sum(row.get('exchange_ok') is True for row in outcomes)
        start, end = (parse_server_time(batch[key]) for key in ('start_at', 'end_at'))
        window = '～'.join(t.time().isoformat(timespec='milliseconds') for t in (start, end))
        lines = [f'{start:%Y-%m-%d} {label} · 换票成功 {exchanged}/{len(outcomes)} · 就绪 {ready}/{len(outcomes)}',
                 f'北京时间 {window}']
        for row in outcomes:
            exchange = row.get('exchange_ok')
            status = '换票成功' if exchange is True else '换票失败' if exchange is False else '换票未确认'
            if exchange is None and row.get('last_code') == '420000':
                status = '未换票 · App 需重新登录（420000）'
            lines.append(f"{self._phone(row)} | {self._message(row.get('message'), 80)} | {status}")
        # Keep the initial key stable for batches enqueued before the upgrade.
        key = 'wed-plan-warmup-' + batch['id'] + ('' if stage == 'initial' else '-' + stage)
        self.enqueue(key, '周三话费券' + label, '\n'.join(lines), manual=manual)

    def flush(self):
        if getattr(self.scheduler, 'plan_controller', None) is not None and self.scheduler.plan_controller.managed:
            return
        accounts = self.runtime.app.extensions['unified_logins'].public()
        current = self.scheduler.now()
        target = current.replace(hour=8, minute=0, second=0, microsecond=0)
        known = {account['id']: account for account in accounts}
        with self.lock:
            changed = False
            if known and current.weekday() == 2 and current >= target - timedelta(minutes=10):
                week = target.date().isoformat()
                if week not in self.runs:
                    self.run(week)
                    changed = True
            for week, run in self.runs.items():
                scope = run.get('accounts', {})
                if not scope or week != self.week():
                    continue
                prepared = run['prepared']
                completed = run['completed']
                for identity, account in scope.items():
                    latest = known.get(identity)
                    if (not latest or latest['status'] != 'active') and identity not in prepared:
                        message = '账号需要恢复登录' if latest else '来源账号已移除'
                        prepared[identity] = {'phone': account['phone_masked'], 'ready': False,
                            'message': message, 'code': 'APP_LOGIN_REQUIRED',
                            'checkedAt': self.scheduler.now().isoformat()}
                        completed[identity] = {'state': 'failed', 'message': message, 'submissions': 0}
                        changed = True
                jobs = self.scheduler.snapshots()
                for account in self.scheduler.manager.snapshots():
                    identity = account['login_id']
                    job = jobs.get(account['id'], {})
                    if identity not in scope:
                        continue
                    preparation = job.get('preparation_result')
                    is_current = str(job.get('run_at', '')).startswith(week)
                    if is_current and preparation and preparation['checkedAt'].startswith(week) and (identity not in prepared or
                            preparation['checkedAt'] > prepared[identity].get('checkedAt', '')):
                        prepared[identity] = {**preparation, 'phone': scope[identity]['phone_masked']}
                        changed = True
                    if is_current and job.get('state') in {'success', 'completed', 'exhausted', 'missed', 'failed', 'cancelled'}:
                        if not (job['state'] == 'failed' and job.get('retryable')) and (
                                identity not in completed or completed[identity].get('finishedAt') != job.get('finished_at')):
                            completed[identity] = {'state': job['state'], 'message': job['message'],
                                'submissions': job['submissions'], 'finishedAt': job.get('finished_at')}
                            changed = True
                    if identity in scope and job.get('skip_week') == week and identity not in completed:
                        prepared.setdefault(identity, {'ready': False, 'code': 'CANCELLED', 'message': '本周任务已停止'})
                        completed[identity] = {'state': 'cancelled', 'message': '本周任务已停止',
                                               'submissions': job['submissions']}
                        changed = True
                if all(identity in prepared for identity in scope):
                    fingerprint = hashlib.sha256(json.dumps({identity: (prepared[identity]['ready'], prepared[identity]['code'])
                        for identity in sorted(scope)}, ensure_ascii=False).encode()).hexdigest()[:16]
                    ready = sum(prepared[identity]['ready'] for identity in scope)
                    lines = [f'{week} 周三话费券预热：就绪 {ready}/{len(scope)}', COUPON_SCHEDULE_MESSAGE]
                    lines += [f"{scope[identity]['phone_masked']} | {prepared[identity]['message']}" +
                              (f"（{prepared[identity]['code']}）" if prepared[identity]['code'] else '') for identity in scope]
                    if run.get('warmupNotified') != fingerprint:
                        self.enqueue('wed-warmup-' + week + '-' + fingerprint, '周三话费券账号预热', '\n'.join(lines))
                        run['warmupNotified'] = fingerprint
                        changed = True
                if not run.get('completionNotified') and all(identity in completed for identity in scope):
                    success = sum(completed[identity]['state'] == 'success' for identity in scope)
                    lines = [f'{week} 周三话费券完成：成功 {success}/{len(scope)}']
                    lines += [f"{scope[identity]['phone_masked']} | {completed[identity]['submissions']} 次 | {completed[identity]['message']}" for identity in scope]
                    self.enqueue('wed-finished-' + week, '周三话费券任务结果', '\n'.join(lines))
                    run['completionNotified'] = True
                    changed = True
            if changed:
                self.save()
