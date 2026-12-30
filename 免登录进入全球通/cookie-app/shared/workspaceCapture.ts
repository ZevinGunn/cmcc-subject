export const MOBILE_CAPTURE_ORIGIN = 'https://client.app.coc.10086.cn'
export const MOBILE_CAPTURE_PATHS = ['/biz-orange/DN/init/startInit', '/biz-orange/LN/uamrandcodelogin/autoLogin', '/biz-orange/LN/uamonekeylogin/autoLogin'] as const
const MOBILE_CAPTURE_PATH_ALIASES: Record<string, typeof MOBILE_CAPTURE_PATHS[number]> = {
  '/biz-orange/dn/init/startinit': MOBILE_CAPTURE_PATHS[0],
  '/biz-orange/ln/uamrandcodelogin/autologin': MOBILE_CAPTURE_PATHS[1],
  '/biz-orange/ln/uamrandcodelogin/autologon': MOBILE_CAPTURE_PATHS[1],
  '/biz-orange/ln/uamonekeylogin/autologin': MOBILE_CAPTURE_PATHS[2],
  '/biz-orange/ln/uamonekeylogin/autologon': MOBILE_CAPTURE_PATHS[2],
}
export const MAX_MOBILE_HAR_BYTES = 32 * 1024 * 1024
export const MAX_MOBILE_CAPTURE_BYTES = 512 * 1024

function normalizedCapturePath(url: unknown) {
  if (typeof url !== 'string') return ''
  try {
    const parsed = new URL(url)
    if (parsed.origin !== MOBILE_CAPTURE_ORIGIN) return ''
    const path = parsed.pathname.replace(/\/+$/, '') || '/'
    return MOBILE_CAPTURE_PATH_ALIASES[path.toLowerCase()] || ''
  } catch {
    return ''
  }
}

type Headers = Array<{ name: string; value: string }>
function headers(value: unknown, allowed: string[]): Headers {
  if (!Array.isArray(value)) return []
  return value.filter(item => item && typeof item.name === 'string' && typeof item.value === 'string' && allowed.includes(item.name.toLowerCase()))
    .map(({ name, value }) => ({ name, value }))
}

/** 浏览器和服务端均裁剪一次；不上传其他域名、业务正文、HAR 注释或指令。 */
export function filterWorkspaceCapture(value: any) {
  if (!Array.isArray(value?.log?.entries)) throw new Error('文件不是有效的 HAR，请从抓包工具导出 HAR 格式。')
  const selected = value.log.entries.filter((entry: any) => entry?.request?.method?.toUpperCase() === 'POST' && normalizedCapturePath(entry.request.url))
  if (selected.length && selected.every((entry: any) => typeof entry.startedDateTime === 'string' && Number.isFinite(Date.parse(entry.startedDateTime)))) {
    selected.sort((a: any, b: any) => Date.parse(a.startedDateTime) - Date.parse(b.startedDateTime))
  }
  const entries = selected.map((entry: any) => ({
      ...(typeof entry.startedDateTime === 'string' && Number.isFinite(Date.parse(entry.startedDateTime)) ? { startedDateTime: entry.startedDateTime } : {}),
      request: { method: 'POST', url: entry.request.url, headers: headers(entry.request.headers, ['x-qen', 'user-agent']), postData: { text: entry.request.postData?.text } },
      response: { status: entry.response?.status, headers: headers(entry.response?.headers, ['x-pen', 'set-cookie']), content: { text: entry.response?.content?.text, encoding: entry.response?.content?.encoding } },
    }))
  if (!entries.length) throw new Error('没有找到初始化和缓存登录请求。请保留登录状态，清空抓包记录后重新启动中国移动 App。')
  if (entries.length > 128) throw new Error('登录记录过多，请清空抓包记录后重新抓取一次 App 启动过程。')
  const capture = { log: { version: '1.2', entries } }
  const bytes = new TextEncoder().encode(JSON.stringify(capture)).length
  if (bytes > MAX_MOBILE_CAPTURE_BYTES) throw new Error('有效登录记录超过 512 KB，请只导出一次启动中的初始化和缓存登录记录。')
  return { capture, entryCount: entries.length, bytes }
}
