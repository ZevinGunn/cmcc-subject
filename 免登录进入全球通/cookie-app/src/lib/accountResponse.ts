import type { ApiResponse } from '../../shared/apiResponse'

type AccountEndpoint = 'api' | 'public-api' | 'account-login-api'

// 旧账号页返回错误对象。V2 客户端抛出异常，由自己的适配层处理。
export async function readJsonResponse<T>(res: Response, scope: AccountEndpoint): Promise<ApiResponse<T>> {
  const text = await res.text()
  if (!text.trim()) {
    return { ok: false, message: `接口返回为空（HTTP ${res.status}）`, errorCode: 'EMPTY_RESPONSE' }
  }
  try {
    const json = JSON.parse(text) as ApiResponse<T>
    if (!json.ok) {
      const label = scope === 'account-login-api' ? scope : `${scope}-error`
      console.warn(`[${label}]`, { status: res.status })
    }
    return json
  } catch {
    console.warn(`[${scope}-invalid-json]`, { status: res.status })
    const snippet = scope === 'account-login-api' ? '' : text.replace(/\s+/g, ' ').trim().slice(0, 500)
    const looksHtml = /^<!doctype|^<html|<body/i.test(snippet)
    return {
      ok: false,
      message: looksHtml
        ? `接口临时返回了页面内容（HTTP ${res.status}），请稍后重试`
        : `接口返回格式异常（HTTP ${res.status}${snippet ? `：${snippet}` : ''}）`,
      errorCode: 'INVALID_JSON',
    }
  }
}
