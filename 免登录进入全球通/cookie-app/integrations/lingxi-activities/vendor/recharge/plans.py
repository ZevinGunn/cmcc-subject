"""Persistent Wednesday plans and bounded execution with one request in flight per account."""
import copy
import json
import logging
import re
import sqlite3
import threading
import time
import uuid
from concurrent.futures import wait
from contextvars import copy_context
from datetime import datetime, timedelta

from .window import dispatch
from .cmcc import ActivityError, SHANGHAI, parse_server_time
from feature_runtime import ThreadPoolExecutor, feature_running

MAX_CONCURRENCY = 4
MIN_INTERVAL_MS = 200
MAX_ATTEMPTS = 150
PREPARE_LEAD = timedelta(minutes=10)
REFRESH_LEAD = timedelta(minutes=5)
BUILTIN_ID = '00000000000000000000000000000001'
DEFAULTS = dict(start_time='07:59:57.000', end_time='08:00:27.000',
                interval_ms=MIN_INTERVAL_MS, max_attempts=MAX_ATTEMPTS,
                auto_concurrency=True, concurrency=MAX_CONCURRENCY)
TERMINAL = {'completed', 'cancelled', 'interrupted', 'failed'}


def safe(value, key=''):
    if re.search(r'token|cookie|session|secret|password|authorization|device|ticket|header', key, re.I):
        return '[已隐藏]'
    if isinstance(value, dict):
        return {str(k): safe(v, str(k)) for k, v in list(value.items())[:100]}
    if isinstance(value, list):
        return [safe(v) for v in value[:100]]
    if isinstance(value, str):
        value = re.sub(r'(?<!\d)(1\d{2})\d{4}(\d{4})(?!\d)', r'\1****\2', value)
        value = re.sub(r'(?i)([\w.-]*(?:token|cookie|session|ticket|authorization)[\w.-]*)[=:：\s]+[^\s,;，]+', r'\1=[已隐藏]', value)
        value = re.sub(r'https?://[^\s]+', '[链接已隐藏]', value)
        return value[:16000] + ('…[已截断]' if len(value) > 16000 else '')
    return value if isinstance(value, (int, float, bool, type(None))) else type(value).__name__


def masked_phone(row):
    phone = safe(str(row.get('phone_masked') or ''))
    return phone if re.fullmatch(r'1\d{2}\*{4}\d{4}', phone) else ''


class RechargePlans:
    def __init__(self, scheduler):
        self.scheduler = scheduler
        self.lock = threading.RLock()
        self.notify_lock = threading.Lock()
        self.retry_after = {}
        self.active = set()
        self.cancelled = set()
        path = scheduler.storage.with_name('recharge-plans.sqlite3') if scheduler.storage else ':memory:'
        if scheduler.storage:
            path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.execute('PRAGMA busy_timeout=5000')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS config (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, plan_id TEXT, occurrence TEXT UNIQUE, payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS accounts (run_id TEXT, account_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(run_id,account_id));
            CREATE TABLE IF NOT EXISTS requests (run_id TEXT, account_id TEXT, sequence INTEGER, payload TEXT NOT NULL,
                PRIMARY KEY(run_id,account_id,sequence));
            CREATE TABLE IF NOT EXISTS notices (run_id TEXT PRIMARY KEY);
        ''')
        self.db.commit()
        self.configured = bool(self.db.execute("SELECT 1 FROM config WHERE id='activated'").fetchone())
        # Uncertain sends are never replayed after a restart.
        with self.lock, self.db:
            for identity, raw in self.db.execute('SELECT id,payload FROM runs').fetchall():
                run = json.loads(raw)
                if run['state'] not in TERMINAL:
                    self._interrupt(identity, run)
                if run['state'] in TERMINAL and not run.get('notified') and not run.get('notification_delegated'):
                    self.db.execute('INSERT OR IGNORE INTO notices VALUES(?)', (identity,))

    def _interrupt(self, identity, run):
        # Submission intent is persisted before the call. A prior rejection on
        # the same account is not a receipt for the latest outstanding intent.
        stopped = self.now()
        submissions = 0
        for aid, record in self.detail(identity)['results'].items():
            requests = record.pop('requests')
            last = requests[-1] if requests else {}
            count = max(record.get('submissions') or 0, last.get('sequence') or 0, int(bool(record.get('submitted'))))
            submissions += count
            if record['state'] in TERMINAL | {'success', 'skipped', 'unknown'}:
                continue
            if last and not last.get('received_at'):
                record.update(last_sent_at=last.get('sent_at'), last_received_at=None, last_response=None,
                              last_code=None, uncertain=True)
            if record.get('uncertain') or (count and not record.get('last_received_at')):
                record.update(uncertain=True, message='服务重启，本次领取回执待确认，未补发')
            elif not count:
                record['message'] = '服务重启，任务中断，未发起领取'
            record.update(state='interrupted', finished_at=stopped, submissions=count)
            self._account(identity, aid, record)
        message = '服务重启，已保留领取记录，未补发' if submissions else '服务重启，任务中断，未发起领取'
        run.update(state='interrupted', finished_at=stopped, message=message, submissions=submissions)
        self._write('runs', identity, run)

    def now(self):
        return self.scheduler.now().astimezone(SHANGHAI).isoformat()

    def _write(self, table, identity, value):
        assert table in {'plans', 'runs'}
        self.db.execute(f'UPDATE {table} SET payload=? WHERE id=?', (json.dumps(value, ensure_ascii=False), identity))

    def _account(self, run, aid, payload):
        self.db.execute('INSERT OR REPLACE INTO accounts VALUES(?,?,?)', (run, aid, json.dumps(payload, ensure_ascii=False)))

    @property
    def managed(self):
        return self.configured or getattr(self.scheduler, 'until_coupon', False)

    def plans(self):
        # The original weekly scope remains dynamic until the administrator saves a plan.
        # Neither listing nor booting the service activates a custom plan.
        if self.managed and not self.configured:
            ids = list(dict.fromkeys(row['id'] for row in self.scheduler.shared_accounts()
                                     if row['status'] == 'active' and not row.get('manualOnly')))
            if not ids:
                return []
            return [dict(DEFAULTS, name='周三充值日', kind='weekly', date='', enabled=True,
                         id=BUILTIN_ID, builtin=True, account_ids=ids)]
        with self.lock:
            return [json.loads(r[0]) for r in self.db.execute('SELECT payload FROM plans ORDER BY rowid')]

    def get_plan(self, identity):
        plan = next((p for p in self.plans() if p['id'] == identity), None)
        if not plan:
            raise ActivityError('计划不存在', 'PLAN_NOT_FOUND', 404)
        return plan

    def save(self, data):
        def invalid(message):
            raise ActivityError(message, 'INVALID_PLAN')
        name = data.get('name', '')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
            invalid('计划名称须为 1～60 字')
        kind = data.get('kind')
        if kind not in {'weekly', 'date'}:
            invalid('请选择每周三或指定日期')
        day = data.get('date', '')
        if kind == 'date':
            try:
                parsed = datetime.strptime(day, '%Y-%m-%d')
                if parsed.strftime('%Y-%m-%d') != day or parsed.weekday() != 2:
                    raise ValueError
            except (ValueError, TypeError):
                invalid('活动计划须选择周三的日期')
        start, end = data.get('start_time', ''), data.get('end_time', '')
        for value in (start, end):
            if not isinstance(value, str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}', value):
                invalid('起止时间须精确到毫秒')
        def seconds(value):
            h, m, s = value.split(':')
            return int(h)*3600 + int(m)*60 + float(s)
        if not 0 < seconds(end)-seconds(start) <= 600:
            invalid('结束须晚于开始，单次执行窗口最多 10 分钟')
        for key, low, high in [('max_attempts', 1, MAX_ATTEMPTS), ('interval_ms', MIN_INTERVAL_MS, 60000), ('concurrency', 1, MAX_CONCURRENCY)]:
            if type(data.get(key)) is not int or not low <= data[key] <= high:
                invalid(f'{key} 须为 {low}～{high} 的整数')
        if type(data.get('enabled')) is not bool or type(data.get('auto_concurrency')) is not bool:
            invalid('开关格式无效')
        ids = data.get('account_ids')
        known = {a['id'] for a in self.scheduler.shared_accounts()}
        if not isinstance(ids, list) or not ids or any(not isinstance(i, str) or i not in known for i in ids) or len(set(ids)) != len(ids):
            invalid('请从账号中心选择参与账号')
        identity = data.get('id') or uuid.uuid4().hex
        if not isinstance(identity, str) or not re.fullmatch(r'[a-f0-9]{32}', identity):
            invalid('计划标识无效')
        existing = self.get_plan(identity) if data.get('id') else None
        plan = {k: copy.deepcopy(data[k]) for k in ('kind', 'enabled', 'auto_concurrency', 'max_attempts', 'interval_ms', 'concurrency')}
        plan.update(id=identity, name=name.strip(), date=day if kind == 'date' else '', start_time=start,
                    end_time=end, account_ids=list(ids), updated_at=self.now(), created_at=existing.get('created_at', self.now()) if existing else self.now())
        if kind == 'date' and plan['enabled'] and parse_server_time(day+'T'+end+'+08:00') <= self.scheduler.now():
            invalid('指定日期的执行窗口已经结束')
        with self.scheduler.lock, self.lock, self.db:
            stopping_builtin = existing and existing.get('builtin') and not plan['enabled']
            if not self.configured and not stopping_builtin and (self.active or self.scheduler.workers or self.scheduler.diagnostic_accounts):
                raise ActivityError('有任务正在预热或执行，结束后再修改计划', 'JOB_RUNNING', 409)
            for other in self.plans() if self.configured and plan['enabled'] else ():
                same_day = other['kind'] == 'weekly' or kind == 'weekly' or other['date'] == day
                if (other['id'] != identity and other['enabled'] and same_day
                        and other['start_time'] < end and start < other['end_time']
                        and set(ids).intersection(other['account_ids'])):
                    invalid('该时段已有相同号码的抢券计划，请调整时段或候选号码')
            if not existing and len(self.plans()) >= 100:
                invalid('最多保留 100 个计划，请编辑现有计划')
            self.db.execute('INSERT OR REPLACE INTO plans VALUES(?,?)', (identity, json.dumps(plan, ensure_ascii=False)))
            self.db.execute("INSERT OR REPLACE INTO config VALUES('activated','true')")
            self.configured = True
            if not plan['enabled']:
                for run_id in self.active:
                    stored = self.db.execute('SELECT plan_id FROM runs WHERE id=?', (run_id,)).fetchone()
                    if stored and stored[0] == identity:
                        self.cancelled.add(run_id)
        self.scheduler.wake.set()
        return plan

    def occurrence(self, plan):
        now = self.scheduler.now().astimezone(SHANGHAI)
        day = plan['date'] if plan['kind'] == 'date' else (now + timedelta(days=(2-now.weekday()) % 7)).date().isoformat()
        return tuple(parse_server_time(day+'T'+plan[k]+'+08:00') for k in ('start_time', 'end_time'))

    def history(self, offset=0):
        with self.lock:
            rows = [json.loads(r[0]) for r in self.db.execute('SELECT payload FROM runs ORDER BY rowid DESC LIMIT 25 OFFSET ?', (offset,))]
            total = self.db.execute('SELECT COUNT(*) FROM runs').fetchone()[0]
        return {'items': rows, 'total': total, 'offset': offset}

    def detail(self, identity):
        with self.lock:
            row = self.db.execute('SELECT payload FROM runs WHERE id=?', (identity,)).fetchone()
            if not row:
                raise ActivityError('记录不存在', 'RUN_NOT_FOUND', 404)
            run = json.loads(row[0])
            results = {}
            for aid, raw in self.db.execute('SELECT account_id,payload FROM accounts WHERE run_id=? ORDER BY rowid', (identity,)):
                result = json.loads(raw)
                result['requests'] = [json.loads(r[0]) for r in self.db.execute('SELECT payload FROM requests WHERE run_id=? AND account_id=? ORDER BY sequence', (identity, aid))]
                results[aid] = result
            return {**run, 'results': results,
                    'submissions': sum(item.get('submissions', 0) for item in results.values())}

    def archive(self, batch):
        """Keep legacy execution records without changing or replaying legacy requests."""
        results = batch['results']
        payload = {k: copy.deepcopy(v) for k, v in batch.items() if k != 'results'}
        payload.update(notification_delegated=True, account_count=len(results),
                       submissions=sum(r.get('submissions', 0) for r in results.values()))
        with self.lock, self.db:
            self.db.execute('INSERT OR IGNORE INTO runs VALUES(?,?,?,?)', (batch['id'], None,
                'archive:'+batch['id'], json.dumps(payload, ensure_ascii=False)))
            self._write('runs', batch['id'], payload)
            for aid, record in results.items():
                entry = {k: safe(v, k) for k, v in record.items() if k not in {'request_records', 'history'}}
                self._account(batch['id'], aid, entry)
                for row in record.get('request_records', []):
                    self.db.execute('INSERT OR REPLACE INTO requests VALUES(?,?,?,?)',
                        (batch['id'], aid, row['sequence'], json.dumps(safe(row), ensure_ascii=False)))

    def archive_legacy(self, aid, job):
        target = job['run_at']
        identity = uuid.uuid5(uuid.NAMESPACE_URL, 'wed-legacy:'+target).hex
        jobs = self.scheduler.snapshots()
        results = {}
        for account_id, row in jobs.items():
            if row.get('run_at') != target:
                continue
            account = self.scheduler.manager.get(account_id)
            results[account_id] = {**row, 'phone_masked': safe(account.name)}
        results[aid] = {**job, 'phone_masked': safe(self.scheduler.manager.get(aid).name)}
        start = parse_server_time(target)-timedelta(seconds=.8)
        ended = all(r['state'] not in {'waiting', 'preparing', 'armed', 'running', 'cancelling'} for r in results.values())
        self.archive({'id': identity, 'name': '原固定周三计划', 'mode': 'legacy',
                      'start_at': start.isoformat(), 'end_at': (parse_server_time(target)+timedelta(seconds=2)).isoformat(),
                      'run_at': target, 'created_at': start.isoformat(), 'state': 'completed' if ended else 'running',
                      'results': results, 'notified': False})

    def protected_window(self):
        if self.active:
            return True
        now = self.scheduler.now()
        for plan in self.plans():
            if plan['enabled']:
                start, end = self.occurrence(plan)
                if start - PREPARE_LEAD - timedelta(minutes=1) <= now < end:
                    return True
        return False

    def previous_submissions(self, run):
        """A new ID, edit or restart must not re-open a submitted window."""
        start, end = (parse_server_time(run[k]) for k in ('start_at', 'end_at'))
        blocked = set()
        with self.lock:
            for identity, raw in self.db.execute('SELECT id,payload FROM runs WHERE id<>?', (run['id'],)):
                previous = json.loads(raw)
                if not previous.get('plan_id'):
                    continue
                left, right = (parse_server_time(previous.get(k)) for k in ('start_at', 'end_at'))
                if not left or not right or start.date() != left.date():
                    continue
                overlap = start < right and left < end
                for aid, row in self.db.execute('SELECT account_id,payload FROM accounts WHERE run_id=?', (identity,)):
                    outcome = json.loads(row)
                    if (outcome.get('uncertain') or outcome.get('state') == 'success'
                            or (outcome.get('submissions') and (overlap or outcome.get('state') == 'interrupted'))):
                        blocked.add(aid)
        return blocked

    def launch(self, plan, start, end, *, test=False):
        with self.scheduler.lock, self.lock, self.db:
            if self.scheduler.load_error:
                raise ActivityError('现有调度存储异常，请先检查', 'SCHEDULE_STORAGE_ERROR', 409)
            if self.active or self.scheduler.workers or self.scheduler.diagnostic_accounts:
                raise ActivityError('当前有任务执行中，请等待结束', 'JOB_RUNNING', 409)
            key = None if test else plan['id']+':'+start.isoformat()
            if key and self.db.execute('SELECT 1 FROM runs WHERE occurrence=?', (key,)).fetchone():
                return None
            if plan.get('builtin') and self.configured:
                return None
            if not test and not plan.get('builtin'):
                current_plan = self.get_plan(plan['id'])
                if current_plan != plan or not current_plan['enabled']:
                    return None
            # Snapshot display identities before any worker starts. Eligibility
            # and credentials are still read live at every preparation/dispatch.
            phones = {row['id']: masked_phone(row) for row in self.scheduler.shared_accounts()}
            current = self.scheduler.now()
            identity = uuid.uuid4().hex
            run = {'id': identity, 'plan_id': plan['id'], 'name': plan['name'], 'mode': 'test' if test else 'plan',
                   'state': 'preparing', 'start_at': start.isoformat(), 'end_at': end.isoformat(),
                   'run_at': start.isoformat(), 'created_at': self.now(), 'settings': copy.deepcopy(plan),
                   'submissions': 0, 'account_count': len(plan['account_ids']), 'notified': False}
            if test:
                run['settings']['max_attempts'] = 1
            if current >= end:
                run.update(state='completed', finished_at=self.now(), message='执行窗口已结束，未补发')
            self.db.execute('INSERT INTO runs VALUES(?,?,?,?)', (identity, plan['id'], key, json.dumps(run, ensure_ascii=False)))
            for aid in plan['account_ids']:
                self._account(identity, aid, {'state': 'skipped' if current >= end else 'waiting',
                    'phone_masked': phones.get(aid, ''), 'submissions': 0, 'message': '窗口已结束，未补发' if current >= end else '等待预热'})
            if current >= end:
                self.db.execute('INSERT INTO notices VALUES(?)', (identity,))
            if current < end:
                self.active.add(identity)
                threading.Thread(target=copy_context().run, args=(self.execute, identity), name='wed-plan-'+identity[:8], daemon=True).start()
            return copy.deepcopy(run)

    def test(self, identity):
        plan = self.get_plan(identity)
        current = self.scheduler.now()
        start = (current + timedelta(minutes=1)).replace(second=0, microsecond=0)
        end = start + timedelta(seconds=30)
        # A manual test reserves accounts immediately, before its scheduled minute.
        for p in self.plans():
            if p['enabled']:
                a, b = self.occurrence(p)
                if current < b and end > a-PREPARE_LEAD:
                    raise ActivityError('正式计划正在预热或即将执行，请稍后测试', 'PLAN_WINDOW_ACTIVE', 409)
        return self.launch(plan, start, end, test=True)

    def tick(self):
        if self.managed and not self.scheduler.load_error and feature_running() and not self.active:
            for plan in self.plans():
                if not plan['enabled']:
                    continue
                start, end = self.occurrence(plan)
                if self.scheduler.now() >= start-PREPARE_LEAD:
                    try:
                        self.launch(plan, start, end)
                    except ActivityError as error:
                        if error.code != 'JOB_RUNNING':
                            raise
        self.notify()

    def update_account(self, identity, aid, **fields):
        with self.lock, self.db:
            row = self.db.execute('SELECT payload FROM accounts WHERE run_id=? AND account_id=?', (identity, aid)).fetchone()
            current = json.loads(row[0])
            current.update(safe(fields))
            self._account(identity, aid, current)

    def wait_for_window(self, identity, deadline):
        """Wait without holding a request slot. Honor a disable during the ten-minute lead."""
        while identity not in self.cancelled and feature_running():
            delay = (deadline - self.scheduler.now()).total_seconds()
            if delay <= 0:
                return not self.scheduler.shutdown_event.is_set()
            if self.scheduler.shutdown_event.wait(min(delay, 1)):
                break
        return False

    def save_warmup(self, identity, stage):
        # Snapshot each round before a new exchange or submission overwrites it.
        # Retry delivery from this snapshot, never by repeating the operation.
        with self.lock, self.db:
            batch = self.detail(identity)
            for aid, item in batch.pop('results').items():
                item.pop('requests')
                snapshot = {k: item.get(k) for k in ('phone_masked', 'state', 'prepared_at', 'last_code',
                                                     'exchange_ok', 'message', 'checked_at')}
                snapshot['checked_at'] = snapshot['checked_at'] or snapshot['prepared_at'] or self.now()
                item.setdefault('warmups', {})[stage] = snapshot
                self._account(identity, aid, item)
            if getattr(self.scheduler, 'plan_prepared', None):
                batch.setdefault('pending_warmups', []).append(stage)
                self._write('runs', identity, batch)
                self.db.execute('INSERT OR IGNORE INTO notices VALUES(?)', (identity,))
        self.notify()

    def release_accounts(self, prepared):
        with self.scheduler.lock:
            for account, _ in prepared.values():
                self.scheduler.diagnostic_accounts.discard(account.id)
            prepared.clear()

    def refresh_candidates(self, identity, candidates):
        rows = self.detail(identity)['results']
        expired = {aid: rows[aid]['expired_revision'] for aid in candidates
                   if type(rows[aid].get('expired_revision')) is int}
        recovered = set()
        if expired:
            try:
                recovered = self.scheduler.recovered_recharge_ids(expired) & set(expired)
            except Exception as error:
                logging.warning('充值日无法核实重新登录的账号 %s', type(error).__name__)
        eligible = []
        for aid in candidates:
            row = rows[aid]
            if not row.get('stop_preparation') or aid in recovered:
                eligible.append(aid)
            else:
                self.update_account(identity, aid, exchange_ok=None, prepared_at=None, checked_at=self.now(),
                                    message='首轮已停止，未重复换票。' + row['message'])
        return eligible

    def execute(self, identity):
        run = self.detail(identity)
        plan = run['settings']
        count = MAX_CONCURRENCY if plan['auto_concurrency'] else plan['concurrency']
        start, end = (parse_server_time(run[key]) for key in ('start_at', 'end_at'))
        shutdown = self.scheduler.shutdown_event
        prepared = {}
        try:
            with ThreadPoolExecutor(max_workers=count, thread_name_prefix='wed-plan') as pool:
                blocked = self.previous_submissions(run)
                candidates = [aid for aid in plan['account_ids'] if aid not in blocked]
                for aid in blocked.intersection(plan['account_ids']):
                    self.update_account(identity, aid, state='skipped', message='已有本场提交或结果待确认，未重复执行')
                refresh_at = start - REFRESH_LEAD
                stages = ['test'] if run['mode'] == 'test' else ['refresh']
                if run['mode'] == 'plan' and self.scheduler.now() < refresh_at:
                    stages.insert(0, 'initial')
                ready = {}
                for index, stage in enumerate(stages):
                    if index:
                        if not self.wait_for_window(identity, refresh_at):
                            return
                        # Recheck transient failures even if the first round yielded
                        # no usable accounts. Never fall back to a first-round ticket.
                        candidates = self.refresh_candidates(identity, candidates)
                        self.release_accounts(prepared)
                    for aid, result in zip(candidates, pool.map(lambda aid: self.prepare(run, aid), candidates)):
                        if result:
                            prepared[aid] = result
                    ready = self.current_candidates(identity, prepared)
                    self.save_warmup(identity, stage)

                def until_start():
                    return (start - self.scheduler.now()).total_seconds()
                # Check retained activity sessions close to the window. Do not wait
                # past the start for a slow verification or attach late accounts.
                if ready and until_start() > 30 and self.wait_for_window(identity, start - timedelta(seconds=30)):
                    # A stalled read must not occupy a dispatch slot after the cutoff.
                    checks_pool = ThreadPoolExecutor(max_workers=count, thread_name_prefix='wed-confirm')
                    try:
                        checks = {checks_pool.submit(self.confirm, run, item): aid for aid, item in ready.items()}
                        done, late = wait(checks, timeout=max(0, until_start() - 1))
                    finally:
                        checks_pool.shutdown(wait=False, cancel_futures=True)
                    for future in late:
                        future.cancel()
                        aid = checks[future]
                        ready.pop(aid)
                        self.update_account(identity, aid, state='skipped', prepared_at=None, checked_at=self.now(),
                                            message='开抢前复核超时，未提交')
                    for future in done:
                        reason = future.result()
                        if reason:
                            aid = checks[future]
                            ready.pop(aid)
                            self.update_account(identity, aid, state='skipped', prepared_at=None, checked_at=self.now(), message=reason)
                if ready and self.wait_for_window(identity, start - timedelta(seconds=1)):
                    ready = self.current_candidates(identity, ready)
                if ready and self.wait_for_window(identity, start):
                    def remaining():
                        return (end - self.scheduler.now()).total_seconds()

                    def attempt(aid, sequence):
                        return self.attempt(run, aid, ready[aid], sequence, end)

                    dispatch(pool, ready, count, attempt, remaining, shutdown)
        except Exception as error:
            logging.warning('充值日批次异常 %s', type(error).__name__)
            with self.lock:
                for aid, result in self.detail(identity)['results'].items():
                    if result['state'] not in TERMINAL | {'success', 'skipped', 'unknown'}:
                        self.update_account(identity, aid, state='failed', message='批次异常，请核对已发请求')
        finally:
            self.release_accounts(prepared)
            with self.lock, self.db:
                batch = self.detail(identity)
                stopped = identity in self.cancelled or shutdown.is_set() or not feature_running()
                for aid, record in batch['results'].items():
                    if record['state'] in {'armed', 'running', 'waiting'}:
                        record.pop('requests')
                        record.update(state='interrupted' if stopped else 'completed', finished_at=self.now(),
                                      message='任务已停止' if stopped else '窗口已结束，未补发')
                        self._account(identity, aid, record)
                summary = {k: v for k, v in batch.items() if k != 'results'}
                summary.update(state='interrupted' if stopped else 'completed',
                               finished_at=self.now(), submissions=sum(r['submissions'] for r in batch['results'].values()))
                self._write('runs', identity, summary)
                self.db.execute('INSERT OR IGNORE INTO notices VALUES(?)', (identity,))
                self.active.discard(identity)
                self.cancelled.discard(identity)
            self.notify()

    def current_candidates(self, identity, prepared):
        if identity in self.cancelled or not prepared:
            return {}
        check = getattr(self.scheduler, 'verified_recharge_ids', None)
        try:
            verified = check(list(prepared)) if check else set(prepared)
            active = {a['id'] for a in self.scheduler.shared_accounts() if a['status'] == 'active'}
        except Exception:
            verified, active = set(), set()
        ready = {}
        for aid, (account, revision) in prepared.items():
            if aid in verified and aid in active and revision == getattr(account.client, 'app_credential_revision', None):
                ready[aid] = (account, revision)
            else:
                self.update_account(identity, aid, state='skipped', prepared_at=None, checked_at=self.now(),
                                    message='主登录已变化、失效或核验未完成，未提交')
        return ready

    @staticmethod
    def ineligible(run, state):
        if not state.get('authenticated') or not state.get('device_ready'):
            return '活动登录或设备核验未通过，未参与'
        if state.get('prize') or state.get('rd_status') in {0, 2, 3, 4, 5, 10}:
            return '本场已有结果、发放中或已锁定，未重复领取'
        if state.get('uncertain') or state.get('rd_status') not in {1, 7}:
            return '活动资格未确认，未参与'
        official = parse_server_time(state.get('server_time'))
        end = parse_server_time(run['end_at'])
        if not official or official.date() != end.date():
            return '未核实本场官方时间，未参与'
        if run['mode'] == 'plan':
            hour = state.get('start_hour')
            if hour not in (8, 10) or official.weekday() != 2:
                return '未核实周三场次，未参与'
            if end <= official.replace(hour=hour, minute=0, second=0, microsecond=0):
                return f'该号码为 {hour:02d}:00 场，不在本次窗口'
        return ''

    def confirm(self, run, item):
        account, revision = item
        try:
            with account.client.operation_lock:
                if run['id'] in self.cancelled or self.scheduler.shutdown_event.is_set() or not feature_running():
                    return '任务已停止'
                state = account.client.refresh(automatic=True)
                if getattr(account.client, 'app_credential_revision', None) != revision:
                    return '预热会话已更换，未提交'
                return self.ineligible(run, state)
        except Exception as error:
            return '开抢前复核失败，未提交：' + type(error).__name__

    def prepare(self, run, aid):
        identity = run['id']
        reserved = None
        account = None
        success = False
        exchange_ok = None
        shared = None
        self.update_account(identity, aid, state='preparing', prepared_at=None, checked_at=None,
                            exchange_ok=None, last_code=None, expired_revision=None, stop_preparation=False,
                            message='正在核验账号并换票')
        try:
            shared = next((a for a in self.scheduler.shared_accounts() if a['id'] == aid), None)
            if not shared or shared['status'] != 'active':
                self.update_account(identity, aid, state='skipped', message='账号中心登录无效，未参与')
                return None
            if (identity in self.cancelled or self.scheduler.shutdown_event.is_set()
                    or not feature_running() or self.scheduler.now() >= parse_server_time(run['end_at'])):
                self.update_account(identity, aid, state='skipped', message='执行窗口结束或功能停止，未参与')
                return None
            account = self.scheduler.ensure_shared_account(shared)
            with self.scheduler.lock:
                if self.scheduler.busy(account.id):
                    self.update_account(identity, aid, state='skipped', message='账号有其他任务，未参与')
                    return None
                self.scheduler.diagnostic_accounts.add(account.id)
                reserved = account.id
            with account.client.operation_lock:
                if getattr(account.client, 'uncertain', False):
                    self.update_account(identity, aid, state='skipped', stop_preparation=True,
                                        message='已有本场提交或结果待确认，未重复执行')
                    return None
                if self.scheduler.prepare_account:
                    self.scheduler.prepare_account(account)
                exchange_ok = False
                account.client.renew_app_session()
                exchange_ok = True
                state = account.client.refresh(automatic=True)
                self.scheduler.manager.update(account, state)
            reason = self.ineligible(run, state)
            if reason:
                self.update_account(identity, aid, state='skipped' if state.get('device_ready') else 'failed',
                                    checked_at=self.now(), exchange_ok=exchange_ok,
                                    stop_preparation=bool(state.get('uncertain') or state.get('prize')
                                                          or state.get('rd_status') in {0, 2, 3, 4, 5, 10}),
                                    message=reason)
                return None
            self.update_account(identity, aid, state='armed', prepared_at=self.now(), exchange_ok=exchange_ok,
                                message='预热有效，等待执行')
            success = True
            return account, getattr(account.client, 'app_credential_revision', None)
        except Exception as error:
            code = str(error.code) if isinstance(error, ActivityError) else 'PREPARATION_FAILED'
            stop = isinstance(error, ActivityError) and (error.retryable is False or error.status in {403, 429}
                    or code in {'214100', '160030', '160019', 'TRAFFIC_LIMITED', 'HTTP_ACCESS_LIMIT'})
            # Only a replacement of an expired primary login may re-enter this round.
            # A new login must never override a risk check, rate limit or uncertain draw.
            expired = (stop and error.status == 401 and exchange_ok is None
                       and code in {'410000', '420000', '400007', 'APP_LOGIN_REQUIRED'})
            self.update_account(identity, aid, state='failed', exchange_ok=exchange_ok, stop_preparation=stop,
                                expired_revision=(shared or {}).get('credential_revision') if expired else None,
                                message=str(error) if isinstance(error, ActivityError) else '预热异常：'+type(error).__name__,
                                last_code=code, checked_at=self.now())
            return None
        finally:
            if reserved and not success:
                with self.scheduler.lock:
                    self.scheduler.diagnostic_accounts.discard(reserved)

    def attempt(self, run, aid, item, seq, end):
        """Return the earliest next turn only for a definite retryable rejection."""
        account, revision = item
        identity = run['id']
        record = None
        sent = None

        def ensure_current():
            if identity in self.cancelled or self.scheduler.shutdown_event.is_set() or not feature_running() or self.scheduler.now() >= end:
                raise ActivityError('执行窗口结束或功能已停用', 'PLAN_ENDED', 409)
            if revision != getattr(account.client, 'app_credential_revision', None):
                raise ActivityError('预热后账号已更新，停止提交', 'APP_CREDENTIALS_CHANGED', 409)
            if getattr(account.client, 'uncertain', False):
                raise ActivityError('已有待确认提交，停止领取', 'CLAIM_UNCONFIRMED', 409)

        def before_submit():
            nonlocal record, sent
            # The client also compares the current provider credentials before
            # entering this callback. Persist intent and counter together.
            with self.lock, self.db:
                ensure_current()
                record = dict(sequence=seq, sent_at=self.now(), received_at=None, duration_ms=None,
                              code=None, response=None, message='已发起，等待响应')
                self.db.execute('INSERT INTO requests VALUES(?,?,?,?)',
                                (identity, aid, seq, json.dumps(record, ensure_ascii=False)))
                self.update_account(identity, aid, state='running', submissions=seq, submitted=True, uncertain=True)
            sent = time.monotonic()

        next_at = None
        try:
            with account.client.operation_lock:
                ensure_current()
                if not any(a['id'] == aid and a['status'] == 'active' for a in self.scheduler.shared_accounts()):
                    raise ActivityError('主登录已失效，停止提交', 'APP_LOGIN_REQUIRED', 401)
                response = account.client.claim_scheduled(before_submit=before_submit)
                code = str(response.get('code', '0'))
                success = response.get('success') is True and code == '0'
                outcome = 'success' if success else 'failed'
                message = response.get('message') or ('已领取' if success else '结果未确认，不再提交')
        except ActivityError as error:
            code, message = str(error.code), str(error)
            response = dict(code=code, message=message, http_status=error.status)
            outcome = 'failed' if record else 'skipped'
            busy_delay = error.busy_delay
            if (sent is not None and seq < run['settings']['max_attempts']
                    and (code in {'160001', '160002'} or busy_delay is not None)
                    and error.status in {400, 409} and error.retryable is not False
                    and not getattr(account.client, 'uncertain', False)):
                # Regular spacing is measured from send. Busy replies and
                # server-directed holds start their cooldown upon receipt.
                next_at = sent + run['settings']['interval_ms'] / 1000
                delay = busy_delay or error.retry_after
                if delay:
                    next_at = max(next_at, time.monotonic() + delay)
                    response['retry_after_seconds'] = delay
        except Exception as error:
            code, message = 'UNKNOWN', '执行异常，停止提交：' + type(error).__name__
            response, outcome = dict(code=code, message=message), 'failed'
        received = self.now()
        uncertain = (bool(getattr(account.client, 'uncertain', False)) or code in {'CLAIM_UNCONFIRMED', 'UNKNOWN'}
                     or (outcome == 'failed' and code == '0'))
        if uncertain:
            next_at = None
            outcome = 'unknown'
            message = '结果待确认，不再提交。' + str(message)
        fields = dict(state='running' if next_at is not None else outcome, message=message, last_code=code, uncertain=uncertain)
        if next_at is None:
            fields['finished_at'] = received
        with self.lock, self.db:
            if record and sent is not None:
                record.update(received_at=received, duration_ms=round((time.monotonic()-sent)*1000, 3),
                              code=code, message=safe(message), response=safe(response))
                self.db.execute('UPDATE requests SET payload=? WHERE run_id=? AND account_id=? AND sequence=?',
                                (json.dumps(record, ensure_ascii=False), identity, aid, seq))
                fields.update(last_response=message, last_sent_at=record['sent_at'], last_received_at=received)
            self.update_account(identity, aid, **fields)
        return next_at

    def notify(self):
        if not self.notify_lock.acquire(blocking=False):
            return
        try:
            with self.lock:
                pending = [row[0] for row in self.db.execute('SELECT run_id FROM notices')]
            for identity in pending:
                self.deliver_notices(identity)
        finally:
            self.notify_lock.release()

    def deliver_notices(self, identity):
        batch = self.detail(identity)
        stages = list(batch.get('pending_warmups', []))
        if batch['state'] in TERMINAL and not batch.get('notified') and not batch.get('notification_delegated'):
            stages.append('result')
        for stage in stages:
            key = (identity, stage)
            if time.monotonic() < self.retry_after.get(key, 0):
                continue
            try:
                if stage == 'result':
                    if not self.scheduler.diagnostic_observer:
                        continue
                    self.scheduler.diagnostic_observer(batch)
                else:
                    results = {aid: item['warmups'][stage] for aid, item in batch['results'].items()}
                    self.scheduler.plan_prepared(dict(batch, warmup_stage=stage, results=results))
            except Exception as error:
                if stage != 'result':
                    self.retry_after[key] = time.monotonic() + 15
                logging.warning('充值日通知暂未入队 %s %s', stage, type(error).__name__)
                continue
            self.retry_after.pop(key, None)
            with self.lock, self.db:
                # Never write a stale batch over a concurrently completed run.
                run = json.loads(self.db.execute('SELECT payload FROM runs WHERE id=?', (identity,)).fetchone()[0])
                if stage == 'result':
                    run['notified'] = True
                else:
                    run['pending_warmups'].remove(stage)
                self._write('runs', identity, run)
                if not run.get('pending_warmups') and (run['state'] not in TERMINAL or run.get('notified')):
                    self.db.execute('DELETE FROM notices WHERE run_id=?', (identity,))
