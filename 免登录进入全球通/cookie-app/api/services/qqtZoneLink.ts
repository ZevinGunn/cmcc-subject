import type { AccountRecord } from './accountsStore.js'
import { cmccRefreshCookieByHome } from './cmcc10086.js'
import { buildQqtSsoLink } from './qqtSign.js'
import { buildAccountYunpanQqtLink, type YunpanQqtTarget } from './yunpanSso.js'
import { YunpanAuthenticationExpired } from './yunpan10086.js'

type ZoneLinkResult = {
  ok: boolean
  ssoUrl?: string
  source?: string
  status?: number
  errorCode?: string
  message?: string
}

type Dependencies = {
  validate10086: typeof cmccRefreshCookieByHome
  build10086: typeof buildQqtSsoLink
  buildYunpan: typeof buildAccountYunpanQqtLink
}

function rewrite10086LinkForTarget(ssoUrl: string, target: YunpanQqtTarget): string {
  if (target === 'zone') return ssoUrl
  const source = new URL(ssoUrl)
  const token = source.searchParams.get('token')
  if (!token) throw new Error('10086 全球通跳转未返回有效票据')
  const url = new URL('https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/new/ssoTokenLogin.action')
  url.search = new URLSearchParams({
    token,
    targetSourceId: '001191',
    enableShare: '1',
    backUrl: 'https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=66050',
  }).toString()
  return url.toString()
}

// A navigation request must never recover WX credentials through QQT just to
// navigate back to QQT. Each source issues its own fresh, unconsumed SSO link.
const defaultDependencies: Dependencies = {
  validate10086: cmccRefreshCookieByHome,
  build10086: buildQqtSsoLink,
  buildYunpan: buildAccountYunpanQqtLink,
}

export async function buildAccountQqtZoneLink(
  rec: AccountRecord,
  targetOrDependencies: YunpanQqtTarget | Dependencies = 'zone',
  suppliedDependencies?: Dependencies,
): Promise<ZoneLinkResult> {
  // Keep the old `(record, dependencies)` call shape for existing consumers.
  const target: YunpanQqtTarget = typeof targetOrDependencies === 'string' ? targetOrDependencies : 'zone'
  const dependencies = typeof targetOrDependencies === 'string'
    ? suppliedDependencies || defaultDependencies
    : targetOrDependencies
  if (rec.disabledAt) return { ok: false, status: 403, errorCode: 'ACCOUNT_DISABLED', message: '账号已禁用，请先启用账号' }

  let cloudFailure: ZoneLinkResult | undefined
  // A currently valid cloud session is the preferred source for both QQT
  // destinations. The issued ticket is target-specific and must not be reused.
  if (rec.yunpanSession?.authorization) {
    try {
      const link = await dependencies.buildYunpan(rec, target)
      return { ok: true, ssoUrl: link.ssoUrl, source: link.source }
    } catch (error) {
      const expired = error instanceof YunpanAuthenticationExpired
      cloudFailure = { ok: false, status: expired ? 410 : 502,
        errorCode: expired ? 'YUNPAN_SESSION_EXPIRED' : 'UPSTREAM_ERROR',
        message: expired ? '云盘 CK 已失效，请重新登录' : '云盘全球通跳转票据获取失败，将尝试 10086 CK' }
    }
  }

  let cmccFailure: ZoneLinkResult | undefined
  const cmccCandidate = rec.cookie && !rec.cookieInvalidAt &&
    (!rec.cookieExpireAt || Date.parse(rec.cookieExpireAt) > Date.now())
  if (cmccCandidate) {
    try {
      const checked = await dependencies.validate10086(rec.cookie!, rec.requestHeaders, rec.newHomeUrl)
      const status = Number(checked.status)
      if (checked.ok && checked.cookie) {
        const link = await dependencies.build10086({ cmccCookie: checked.cookie, requestHeaders: rec.requestHeaders })
        if (link.ok && link.ssoUrl) {
          return { ok: true, ssoUrl: rewrite10086LinkForTarget(link.ssoUrl, target), source: 'fresh-cmcc-sso' }
        }
        cmccFailure = { ok: false, status: 502, errorCode: 'QQT_SSO_FAILED', message: '10086 全球通跳转接口未返回有效链接，请稍后重试' }
      } else if (status !== 200 && status !== 401 && !(status >= 300 && status < 400)) {
        cmccFailure = { ok: false, status: 502, errorCode: 'UPSTREAM_ERROR', message: '10086 登录校验接口暂不可用，请稍后重试' }
      }
    } catch {
      cmccFailure = { ok: false, status: 502, errorCode: 'UPSTREAM_ERROR', message: '10086 跳转请求网络异常，请稍后重试' }
    }
  }

  // A network/server failure does not prove credential expiry, even if the
  // alternative credential is missing or explicitly rejected by its server.
  return cmccFailure || cloudFailure || { ok: false, status: 410, errorCode: 'COOKIE_INVALID',
    message: '云盘 CK 和 10086 CK 均不可用或已失效，请重新登录' }
}
