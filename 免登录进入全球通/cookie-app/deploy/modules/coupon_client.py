"""Keep ambiguous wallet ticket failures separate from primary login expiry."""
from core.gateway import AppLoginSession
from modules.coupons.client import APP_TOKEN_PATH, CouponClient, CouponError


class _TicketSession:
    def __init__(self, session):
        self.session = session

    def call(self, path, *args, **kwargs):
        result = self.session.call(path, *args, **kwargs)
        code = str(result[1].get('retCode'))
        if path == APP_TOKEN_PATH and code in ('000001', '999996', '999997'):
            # These responses do not prove that UID expired, even on iOS.
            raise CouponError('卡券换票未完成（getBigNetToken：' + code +
                              '），尚无法确认原因；已保留主账号缓存，请稍后重试。',
                              'COUPON_AUTH_UNCONFIRMED', 502)
        return result


class WorkspaceCouponClient(CouponClient):
    def __init__(self, credentials_provider, *, app_factory=AppLoginSession.from_credentials, **kwargs):
        super().__init__(credentials_provider, app_factory=lambda snapshot: _TicketSession(app_factory(snapshot)), **kwargs)
