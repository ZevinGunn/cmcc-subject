"""Transport for the check-in module's primary, account-scoped session."""
import logging

from curl_cffi import CurlECode, CurlInfo
from core.transport import FeatureSession, RequestException
from modules.checkin.client import CheckinClient


_log = logging.getLogger('checkin.transport')


def _stage(code, info):
    if code == CurlECode.COULDNT_RESOLVE_HOST:
        return 'dns'
    if code == CurlECode.INTERFACE_FAILED:
        return 'interface'
    if code == CurlECode.COULDNT_CONNECT:
        return 'tcp'
    if code in (CurlECode.SSL_CONNECT_ERROR, CurlECode.PEER_FAILED_VERIFICATION):
        return 'tls'
    if info.get(CurlInfo.APPCONNECT_TIME):
        return 'http'
    if info.get(CurlInfo.CONNECT_TIME):
        return 'tls'
    # Reused connections may have no DNS/TCP/TLS timings. Do not infer a DNS outage.
    return 'unknown'


class CheckinSession(FeatureSession):
    def __init__(self):
        # The pinned Chrome transport intermittently stalls before TLS completes.
        # Keep the app's headers, certificate verification, feature lease and direct route.
        super().__init__(trust_env=False, curl_infos=[CurlInfo.CONNECT_TIME, CurlInfo.APPCONNECT_TIME])

    def request(self, method, url, **kwargs):
        try:
            return super().request(method, url, **kwargs)
        except RequestException as error:
            # Log only fixed labels and numbers. Never retry here, even on timeout.
            if error.code:
                info = getattr(error.response, 'infos', None) or {}
                _log.warning('checkin transport stage=%s curl=%d', _stage(error.code, info), error.code)
            raise


class WorkspaceCheckinClient(CheckinClient):
    def __init__(self, *args, **kwargs):
        kwargs.setdefault('session_factory', CheckinSession)
        super().__init__(*args, **kwargs)
