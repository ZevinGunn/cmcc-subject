"""Keep legacy COC welfare check-ins separate from COC3 task records."""
from urllib.parse import urlsplit

from curl_cffi import CurlInfo

from activities.lingxi_welfare.api import (
    APP_UA, COC_ORIGIN, NGUAC_VALID_URL, LINGXI_H5_URL, LingxiWelfareClient, WelfareError, _append_page_recorded,
)
from core.transport import RequestException, requests
from activities.coc_client import CocClient, CocError


def _welfare_session():
    # 原 Chrome 配置在本机直连时可能耗尽 10 秒的 TLS 建连窗口。
    # 使用标准 TLS，并保留上层的功能开关、直连策略和同一轮换票的 Cookie。
    return requests.Session(curl_infos=[
        CurlInfo.NAMELOOKUP_TIME, CurlInfo.CONNECT_TIME, CurlInfo.APPCONNECT_TIME,
        CurlInfo.REQUEST_SIZE, CurlInfo.TOTAL_TIME,
    ])


def _timeout_reason(error):
    # 超时时 libcurl 可能把 STARTTRANSFER_TIME 记为总耗时，不能据此判断收到响应。
    info = getattr(error.response, 'infos', None) or {}
    size = info.get(CurlInfo.REQUEST_SIZE)
    if size and size > 0:
        reason = '请求已发出，等待响应超时'
    elif size == 0 and info.get(CurlInfo.APPCONNECT_TIME) == 0 and info.get(CurlInfo.CONNECT_TIME, 0) > 0:
        reason = ' TLS 握手超时，换票请求未发出'
    elif size == 0 and info.get(CurlInfo.CONNECT_TIME) == 0 and info.get(CurlInfo.NAMELOOKUP_TIME, 0) > 0:
        reason = ' TCP 连接超时，换票请求未发出'
    else:
        reason = '超时'
    seconds = info.get(CurlInfo.TOTAL_TIME)
    return f'{reason}（{seconds:.1f} 秒）' if seconds else reason


class WorkspaceWelfareClient(LingxiWelfareClient):
    def __init__(self, snapshot, *, session_factory=None, wait_fn=None):
        super().__init__(snapshot, session_factory=session_factory or _welfare_session, wait_fn=wait_fn)

    def _exchange_lingxi_session(self, nguac_client):
        try:
            shared = self.snapshot.get('_shared_lingxi_auth')
            if callable(shared):
                # 灵犀票据与全网活动主会话有不同的校验，不能互相覆盖 Cookie。
                token = shared()
                response = nguac_client.get(NGUAC_VALID_URL,
                    params={'authCode': token, 'sdkAppkey': 'zgydAppSDK'},
                    headers={'User-Agent': APP_UA, 'Referer': LINGXI_H5_URL,
                             'Accept': 'application/json, text/plain, */*'},
                    timeout=(10, 20), allow_redirects=False)
                if response.status_code in (401, 403):
                    raise WelfareError('灵犀活动未接受共享授权，本次未提交打卡。', 'LINGXI_AUTH_FAILED', 401)
                try:
                    value = response.json()
                except ValueError:
                    value = {}
                # nguac 会话仅供可选领奖使用。旧接口可能不返回此协议的响应；
                # 与上游行为一致，聊天继续使用已被工作台验证的票据。
                if response.status_code != 200 or not isinstance(value, dict) or 'rtnCode' not in value:
                    return token, ''
                if str(value['rtnCode']) != '0':
                    raise WelfareError('灵犀活动未接受共享授权，本次未提交打卡。', 'LINGXI_AUTH_FAILED', 401)
                bean = value.get('bean') if isinstance(value.get('bean'), dict) else {}
                return (bean.get('authCode') if isinstance(bean.get('authCode'), str) and bean['authCode'] else token,
                        bean.get('sessionId') if isinstance(bean.get('sessionId'), str) else '')
            return super()._exchange_lingxi_session(nguac_client)
        except RequestException as exc:
            raise WelfareError('灵犀活动授权连接失败，本次未提交打卡。', 'UPSTREAM_NETWORK') from exc
        except WelfareError as error:
            cause = error.__cause__
            if error.code != 'UPSTREAM_NETWORK' or not isinstance(cause, RequestException):
                raise
            # 换票在打卡前完成。底层异常可能含网址或凭据，仅输出固定提示。
            reason = {
                6: '域名解析失败', 7: '连接失败',
                35: '安全连接失败', 45: '本机直连网卡不可用', 60: '证书验证失败',
            }.get(getattr(cause, 'code', None), '网络异常')
            if cause.code == 28:
                reason = _timeout_reason(cause)
            elif isinstance(cause.__cause__, OSError):
                reason = '本机直连网络不可用'
            raise WelfareError(f'灵犀换票{reason}，本次未提交打卡。', error.code, error.status) from error

    def _recover_snapshot(self):
        try:
            return super()._recover_snapshot()
        except WelfareError as exc:
            if getattr(exc.__cause__, 'code', None) == 'ACCOUNT_BUSY':
                raise WelfareError('该号码正被任务占用，会话恢复已延后，尚未提交打卡。', 'ACCOUNT_BUSY', 409) from exc
            raise

    def _run_coc_checkin(self, activity_url, sign_token, act_name, channel_id, countdown, *, stop_event=None, emit):
        parsed = urlsplit(activity_url)
        if parsed.hostname != 'dev.coc.10086.cn' or parsed.path.rstrip('/') != '/coc/web6/ageFeedbackV2':
            return super()._run_coc_checkin(activity_url, sign_token, act_name, channel_id, countdown,
                                          stop_event=stop_event, emit=emit)
        # Observed in ageFeedbackV2 chunk-10dadcd2.5815f23b.js, LingxiCountdownComp.
        # Its finishClockIn contract is not the COC3 insertSignRecord contract.
        # Legacy COC uses its own authenticated cookies, not the COC3 phone token.
        coc = CocClient(lambda: self.snapshot, entry=activity_url, session_factory=self.session_factory)
        try:
            try:
                coc.connect()
            except CocError as error:
                raise WelfareError('旧版活动认证未完成（' + str(error.code)[:32] + '），尚未提交打卡。',
                                   'COC_AUTH_FAILED', error.status) from error
            client = coc.client
            self._sleep(float(countdown), stop_event)
            if stop_event is not None and stop_event.is_set():
                raise WelfareError('任务已手动停止。', 'STOPPED', 409)
            emit('使用旧版活动接口提交打卡记录…')
            try:
                response = client.post(COC_ORIGIN + '/coc/activities/linxi/finishClockIn',
                    json={'linxiToken': sign_token}, headers={
                        'User-Agent': APP_UA, 'Origin': COC_ORIGIN,
                        'Referer': activity_url, 'Content-Type': 'application/json',
                    }, timeout=(10, 20), allow_redirects=False)
            except RequestException as error:
                raise WelfareError('旧版打卡响应未确认，未自动重发，请先核对官方进度。', 'SIGN_RESULT_UNCERTAIN') from error
            try:
                result = response.json()
            except ValueError as error:
                raise WelfareError('旧版打卡响应无法识别，未自动重发。', 'SIGN_RESULT_UNCERTAIN') from error
            data = result.get('data') if isinstance(result, dict) else None
            if (response.status_code != 200 or not isinstance(result, dict) or str(result.get('code')) != '0' or not isinstance(data, dict)
                    or not (data.get('status') is True or data.get('rtnMsg') == '今日已打卡')):
                code = str(result.get('code', 'unknown'))[:32] if isinstance(result, dict) else 'unknown'
                raise WelfareError('旧版活动未确认打卡成功（' + code + '），未自动重发。', 'SIGN_RECORD_FAILED')
        finally:
            coc.close()
        page_name = act_name or '灵犀福利官'
        user_ask = f'完成灵犀福利官【{page_name}】打卡'
        return page_name, data.get('status') is not True, user_ask, {
            'initPageUrl': _append_page_recorded(activity_url),
            'ext': {'envClass': f'灵犀福利官-【{page_name}】', 'userAsk': user_ask,
                    'entranceType': '灵犀福利官', 'pCode': channel_id or 'lingxi_skill_hub'},
        }
