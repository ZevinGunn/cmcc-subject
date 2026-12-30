"""将主登录更新和常规保活分开，旧 App 会话的业务票据不能跨登录复用。"""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from types import SimpleNamespace

from core.credential_cache import CredentialCache
from core.errors import AuthRequiredError, GatewayError, HarImportError
from core.models import AccountSnapshot
from core.pool import AccountPool


class LoginConflict(HarImportError):
    def __init__(self):
        super().__init__('账号来源或版本已变更，请重新核对当前账号。', code='ACCOUNT_SOURCE_CHANGED', status=409)


def iso_time():
    return datetime.now(timezone.utc).isoformat()


def timestamp(value):
    if not isinstance(value, str):
        raise ValueError
    date = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if date.tzinfo is None or date.timestamp() <= 0 or date > datetime.now(timezone.utc) + timedelta(minutes=1):
        raise ValueError
    return date.timestamp()


def check_source(account, owner, updated, fingerprint):
    if not account:
        return
    meta = account.meta
    if meta.get('shared_workspace_owner') and owner != meta['shared_workspace_owner']:
        raise LoginConflict()
    old = meta.get('shared_login_at')
    same_source = fingerprint == meta.get('shared_capture_sha256')
    if old and ((updated and updated < old) or ((not updated or updated == old) and not same_source)):
        raise LoginConflict()


# 由导入器或登录路由声明本次主身份替换。定时保活不经过此上下文。
_source = ContextVar('module_login_source', default=None)


@contextmanager
def login_source(owner, fingerprint, updated, kind, verified=0):
    source = dict(owner=owner, fingerprint=fingerprint, updated=updated, kind=kind, verified=verified)
    token = _source.set(source)
    try:
        yield source
    finally:
        _source.reset(token)


class SharedAccountPool(AccountPool):
    def reject_shared_login(self, phone, owner, fingerprint, rejected):
        """只接受同一主登录的明确拒绝。先等单号保活完成，再核对版本与成功时间。"""
        if rejected > self.now():
            raise ValueError
        with self.phone_lock(phone), self.lock:
            account = self.get_by_phone(phone)
            if not account or account.status == 'risk_blocked':
                return False
            meta = account.meta
            if (meta.get('shared_workspace_owner') != owner or meta.get('shared_capture_sha256') != fingerprint
                    or not meta.get('shared_login_at')
                    or rejected <= max(meta['shared_login_at'], account.keepalive.last_ok_at,
                                       meta.get('shared_rejected_at', 0))):
                return False
            # 让旧快照的轮换和活动换票同时失效，保留历史会话与独立授权。
            revision = account.credential_revision + 1
            message = '工作台核验时 App 登录已失效，请重新登录或更新抓包。'
            changes = dict(status='login_required', status_message=message, checked_at=rejected,
                           credential_revision=revision,
                           meta=dict(meta, shared_rejected_at=rejected, lingxi_ready=False, app_login_revision=revision),
                           keepalive=replace(account.keepalive, last_error_code='APP_LOGIN_REJECTED',
                                             last_error_message=message))
            # 上游 _persist 会吞掉写库失败。应先落库，成功后再更新内存里的原对象。
            if self.storage:
                self.storage.save_account(replace(account, **changes))
            for key, value in changes.items():
                setattr(account, key, value)
            self._record_event(account.id, 'auth_required', code='APP_LOGIN_REJECTED', message=message)
            return True

    def import_har(self, texts, **options):
        captures = tuple(texts)
        source = _source.get()
        if source and source.get('iso'):
            source['captures'] = captures
        return super().import_har(captures, **options)

    def upsert_account(self, **fields):
        source = _source.get()
        if source is None:
            with login_source(None, None, self.now(), 'local'):
                return self.upsert_account(**fields)
        phone = fields['phone']
        with self.phone_lock(phone):
            existing = self.get_by_phone(phone)
            check_source(existing, source['owner'], source['updated'], source['fingerprint'])
            if source['kind'] == 'mobile_cache':
                # 模块直导在收到工作台权威指纹前，只按原始 App 会话识别重传。
                # 保活后的 cookie 已改变，不能直接比较当前值。此标记不用于授权。
                raw = [phone, fields['cookie'], fields['xk'], fields['device_id'], fields['app_profile'].package_name]
                source['har_record'] = sha256(json.dumps(raw).encode()).hexdigest()
                if existing and source['har_record'] == existing.meta.get('last_har_record'):
                    if existing.meta.get('shared_login_kind') != 'mobile_cache':
                        raise LoginConflict()
                    if source.get('iso'):
                        source['snapshot'] = self._make_snapshot(existing)
                        source['pair_identity'] = SimpleNamespace(phone=phone, cookie=fields['cookie'], xk=fields['xk'])
                        source['app_login_revision'] = existing.meta['app_login_revision']
                        source['fingerprint'] = existing.meta.get('shared_capture_sha256')
                        return existing
            # 核心库对空值会保留旧字段。新身份必须只采用本次登录的有效期和刷新令牌。
            source['replacement'] = (fields.get('validity_term') or '', fields.get('refresh_token') or '')
            return super().upsert_account(**fields)

    def refresh_account(self, account_id, **options):
        account = self.get_by_id(account_id)
        if not account or options.get('force') or options.get('stale_cookie') is not None:
            return super().refresh_account(account_id, **options)
        # 批量导入先保存再核验。不要让 poke 和 5 秒轮询同时发起另一份保活。
        # 在号码锁内重新判断，避免轮询看到旧版本后排队抢先刷新新会话。
        with self.phone_lock(account.phone):
            current = self.get_by_id(account_id)
            if (current and current.status == 'active' and current.meta.get('shared_login_kind') == 'mobile_cache'
                    and not current.keepalive.last_ok_at and self.now() < current.meta.get('app_login_at', 0) + 90):
                raise GatewayError('工作台正在核验新缓存，稍后自动保活。', code='ACCOUNT_BUSY', status=409)
            return super().refresh_account(account_id, **options)

    def _persist(self, account):
        # 父类在号码锁及全池锁内先落库，再通知各活动；此处一次写完新状态，避免半更新。
        source = _source.get()
        if source and (replacement := source.pop('replacement', None)) is not None:
            account.meta.pop('shared_rejected_at', None)
            account.validity_term, account.refresh_token = replacement
            account.keepalive.last_ok_at = source['verified']
            account.keepalive.last_autologin_at = 0
            if source.get('har_record'):
                account.meta['last_har_record'] = source['har_record']
            account.meta.update(shared_login_at=source['updated'] or account.checked_at,
                                shared_login_kind=source['kind'], shared_workspace_owner=source['owner'],
                                shared_capture_sha256=source['fingerprint'], lingxi_ready=False,
                                app_login_revision=account.credential_revision, app_login_at=account.checked_at)
            source['snapshot'] = self._make_snapshot(account)
        elif account.status == 'active' and account.keepalive.last_ok_at > account.meta.get('shared_rejected_at', 0):
            account.meta.pop('shared_rejected_at', None)
        super()._persist(account)


def _independent(scope):
    # 伙伴登录、微信渠道授权和设备绑定由各自的授权入口维护。
    return scope in {'partner:taobao', 'checkin:kuaishou', 'checkin:baidu-map'} or scope.startswith(
        ('wechat-checkin:', 'web-checkin:', 'native-group-device:'))


_exchange = ContextVar('activity_exchange', default=None)


class _SessionStorage:
    """上游缓存先写持久层再写内存。将换票开始时的登录代次一并写进同一条记录。"""
    def __init__(self, storage):
        self.storage = storage

    def __getattr__(self, key):
        return getattr(self.storage, key)

    def save_credentials(self, scope, identity, saved):
        binding = _exchange.get()
        if binding and binding[:2] == (scope, identity):
            saved['app_login_revision'] = binding[2]
        self.storage.save_credentials(scope, identity, saved)


class LoginCredentialCache(CredentialCache):
    """按实际主登录代次隔离活动缓存；保活正常轮换仍可复用已验证的业务会话。"""
    pool = None

    def __init__(self, storage=None, **options):
        super().__init__(_SessionStorage(storage) if storage else None, **options)

    @classmethod
    def account(cls, snapshot):
        # 固定版本的咪咕、通话组队、卡券和充值日仍调用单值键接口。
        return cls.account_key(snapshot)[0]

    def _login(self, scope, snapshot):
        if self.pool is None or _independent(scope):
            return None
        identity, phone = self.account_key(snapshot)
        account = self.pool.get_by_phone(phone) if identity == phone else self.pool.get_by_id(identity)
        return account if account and account.phone == phone else None

    def peek(self, scope, snapshot):
        saved = super().peek(scope, snapshot)
        if saved:
            account = self._login(scope, snapshot)
            if account:
                if account.meta.get('shared_rejected_at'):
                    return None
                if 'app_login_revision' in saved:
                    if saved['app_login_revision'] != account.meta.get('app_login_revision', 0):
                        return None
                elif saved.get('created_at', 0) < account.meta.get('app_login_at', 0):
                    return None
        return saved

    def _check_login(self, scope, snapshot):
        account = self._login(scope, snapshot)
        if account:
            if account.meta.get('shared_rejected_at'):
                raise AuthRequiredError('App 登录已失效，请重新登录。')
            revision = snapshot.credential_revision if isinstance(snapshot, AccountSnapshot) else snapshot.get('credential_revision')
            cookie = snapshot.cookie if isinstance(snapshot, AccountSnapshot) else snapshot.get('cookie')
            old = revision is not None and revision < account.meta.get('app_login_revision', 0)
            if old or (revision is None and cookie and cookie != account.cookie and account.meta.get('app_login_revision')):
                raise GatewayError('账号已重新登录，请刷新活动。', code='ACCOUNT_SOURCE_CHANGED', status=409)
            return account.meta.get('app_login_revision', 0)

    @contextmanager
    def _exchange_guard(self, scope, snapshot):
        revision = self._check_login(scope, snapshot)
        binding = (scope, self.account_key(snapshot)[0], revision) if revision is not None else None
        token = _exchange.set(binding)
        try:
            yield
            if revision != self._check_login(scope, snapshot):
                raise GatewayError('活动换票期间账号已更新，请刷新活动。', code='ACCOUNT_SOURCE_CHANGED', status=409)
        finally:
            _exchange.reset(token)

    def connect(self, scope, snapshot, client, initialize, **options):
        with self._exchange_guard(scope, snapshot):
            def current_session():
                data = initialize()
                self._check_login(scope, snapshot)
                return data

            return super().connect(scope, snapshot, client, current_session, **options)

    def install(self, scope, snapshot, client, data, **options):
        with self._exchange_guard(scope, snapshot):
            return super().install(scope, snapshot, client, data, **options)
