import { Router, type Request, type Response } from 'express'
import crypto from 'node:crypto'
import type { LoginResp, SendSmsResp } from '../services/cmccTypes.js'
import { cmccLoginBySms, cmccSendSms } from '../services/cmcc10086.js'
import { getServiceLoginAccess } from '../services/serviceLoginGuard.js'
import { describeCmccLoginError } from '../services/cmccLoginError.js'

const router = Router()

function isValidPhone(phone: string): boolean {
  return /^1\d{10}$/.test(phone)
}

function isSixDigitCode(code: string): boolean {
  return /^\d{6}$/.test(code)
}

router.post('/sms/send', async (req: Request, res: Response<SendSmsResp>) => {
  const requestId = crypto.randomUUID()
  const phone = String((req.body?.phone ?? '')).trim()

  if (!isValidPhone(phone)) {
    res.status(400).json({
      ok: false,
      message: '手机号格式不正确',
      errorCode: 'INVALID_PHONE',
      requestId,
    })
    return
  }
  const access = getServiceLoginAccess(req)
  if (!access.ok) {
    res.status(403).json({
      ok: false,
      message: access.message || '服务端登录已关闭',
      errorCode: 'SERVICE_LOGIN_DISABLED',
      requestId,
    })
    return
  }
  let requestHeaders: Record<string, string> | undefined = undefined
  try {
    requestHeaders =
      req.body?.headers && typeof req.body?.headers === 'object'
        ? (req.body.headers as Record<string, string>)
        : undefined
  } catch {
    requestHeaders = undefined
  }
  try {
    const r = await cmccSendSms(phone, requestHeaders)
    if (!r.ok) {
      res.status(502).json({
        ok: false,
        message: r.message || '发送验证码失败',
        errorCode: String(r.status ?? 'UPSTREAM_ERROR'),
        requestId,
      })
      return
    }

    res.json({
      ok: true,
      data: {
        cooldownSeconds: 60,
      },
      requestId,
    })
  } catch (e) {
    const { httpStatus, message, errorCode } = describeCmccLoginError(e)
    console.error('[cmcc-login]', JSON.stringify({ operation: 'sms-send', requestId, errorCode }))
    res.status(httpStatus).json({
      ok: false,
      message,
      errorCode,
      requestId,
    })
  }
})

router.post('/login', async (req: Request, res: Response<LoginResp>) => {
  const requestId = crypto.randomUUID()
  const phone = String((req.body?.phone ?? '')).trim()
  const code = String((req.body?.code ?? '')).trim()

  if (!isValidPhone(phone)) {
    res.status(400).json({
      ok: false,
      message: '手机号格式不正确',
      errorCode: 'INVALID_PHONE',
      requestId,
    })
    return
  }
  if (!isSixDigitCode(code)) {
    res.status(400).json({
      ok: false,
      message: '请输入 6 位数字验证码',
      errorCode: 'INVALID_CODE',
      requestId,
    })
    return
  }
  const access = getServiceLoginAccess(req)
  if (!access.ok) {
    res.status(403).json({
      ok: false,
      message: access.message || '服务端登录已关闭',
      errorCode: 'SERVICE_LOGIN_DISABLED',
      requestId,
    })
    return
  }
  let requestHeaders: Record<string, string> | undefined = undefined
  try {
    requestHeaders =
      req.body?.headers && typeof req.body?.headers === 'object'
        ? (req.body.headers as Record<string, string>)
        : undefined
  } catch {
    requestHeaders = undefined
  }
  try {
    const r = await cmccLoginBySms(phone, code, requestHeaders)
    if (!r.ok || !r.cookie) {
      res.status(502).json({
        ok: false,
        message: r.message || '登录失败',
        errorCode: String(r.status ?? 'UPSTREAM_ERROR'),
        requestId,
      })
      return
    }

    res.json({
      ok: true,
      data: {
        cookie: r.cookie,
      },
      requestId,
    })
  } catch (e) {
    const { httpStatus, message, errorCode } = describeCmccLoginError(e)
    console.error('[cmcc-login]', JSON.stringify({ operation: 'sms-login', requestId, errorCode }))
    res.status(httpStatus).json({
      ok: false,
      message,
      errorCode,
      requestId,
    })
  }
})

export default router
