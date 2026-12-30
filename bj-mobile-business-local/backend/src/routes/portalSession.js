import { getSession } from '../services/sessionStore.js'
import { fail } from '../utils/response.js'

// 门户业务约定用 HTTP 200 返回会话错误。认证、调试和商城接口使用各自的状态码。
export function requireSession(req, res) {
  const session = getSession(req.body?.sessionId || req.query?.sessionId)
  if (!session) {
    fail(res, 200, '登录会话不存在或已过期，请重新登录', 'SESSION_NOT_FOUND')
    return null
  }
  if (!session.accessToken) {
    fail(res, 200, '当前会话未完成门户登录，请重新登录', 'NOT_LOGGED_IN')
    return null
  }
  return session
}
