import { httpsRequestText } from './cmccHttp.js'

export const QQT_BASE = 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/'

// 旧会话和新换票会话查询同一端点。两者的 Cookie 内容、业务码判定和异常不同。
export function requestQqtLoginStatus(cookie: string, request = httpsRequestText) {
  return request({
    url: QQT_BASE + 'checkLoginStatus.action',
    method: 'GET',
    headers: {
      Cookie: cookie,
      'X-Requested-With': 'XMLHttpRequest',
      Referer: QQT_BASE + 'res/wap/xdrNormal.html',
    },
    timeoutMs: 12000,
  })
}

export async function isQqtTokenAuthenticated(accessToken: string, request = httpsRequestText): Promise<boolean> {
  const response = await requestQqtLoginStatus(`access_token=${accessToken}`, request)
  if (response.statusCode !== 200) throw new Error('全球通登录状态暂不可查询')
  let payload: { status?: unknown; msg?: string }
  try { payload = JSON.parse(response.bodyText) } catch { throw new Error('全球通登录状态响应异常') }
  if (payload.status === '1') return true
  if (payload.status === '0' && /未登录|登录失效|请先登录/.test(payload.msg || '')) return false
  throw new Error('全球通登录状态未确认')
}
