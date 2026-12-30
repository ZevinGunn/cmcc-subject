import type { DetailedApiResponse as ApiResp } from '../../shared/apiResponse.js'
import crypto from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { fail } from './routeError.js'
import { canUseBroadbandAccount, orderAccess, type AccountAccess } from './accountAccess.js'
import {
  assertQqtPremiumBroadbandSessionAccess,
  checkQqtPremiumBroadband,
  createQqtPremiumBroadbandSession,
  deleteQqtPremiumBroadbandSession,
  QqtPremiumBroadbandError,
  sendQqtPremiumBroadbandSms,
  submitQqtPremiumBroadband,
  verifyQqtPremiumBroadbandSms,
} from '../services/qqtPremiumBroadbandOrder.js'

const router = Router()

function handleError(res: Response, error: unknown, requestId: string): void {
  if (error instanceof QqtPremiumBroadbandError) {
    fail(res, error.status, error.message, requestId, error.code, error.response)
    return
  }
  fail(res, 500, '服务端异常', requestId, 'SERVER_ERROR')
}

async function requireSession(req: Request, res: Response, requestId: string): Promise<AccountAccess | null> {
  const access = await orderAccess.resolve(req, res, requestId)
  if (!access) return null
  assertQqtPremiumBroadbandSessionAccess(String(req.params.id || ''), access.ownerKey)
  return access
}

router.post('/sessions', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    const access = await orderAccess.resolve(req, res, requestId)
    if (!access) return
    const accountId = String(req.body?.accountId || '').trim()
    const loginSessionId = String(req.body?.loginSessionId || '').trim()
    if (!accountId) return fail(res, 400, '请选择办理账号', requestId, 'ACCOUNT_REQUIRED')
    if (!loginSessionId) return fail(res, 401, '请先完成北京移动登录', requestId, 'BMCC_LOGIN_REQUIRED')
    if (!(await canUseBroadbandAccount(access, accountId))) return fail(res, 403, '只能使用当前用户关联账号', requestId, 'ACCOUNT_FORBIDDEN')
    const session = await createQqtPremiumBroadbandSession({ ownerKey: access.ownerKey, accountId, loginSessionId })
    res.json({ ok: true, data: { session }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

router.delete('/sessions/:id', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    if (!(await requireSession(req, res, requestId))) return
    res.json({ ok: true, data: { deleted: deleteQqtPremiumBroadbandSession(String(req.params.id)) }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

router.post('/sessions/:id/check', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    if (!(await requireSession(req, res, requestId))) return
    const session = await checkQqtPremiumBroadband(String(req.params.id))
    res.json({ ok: true, data: { session }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

router.post('/sessions/:id/submit', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    if (!(await requireSession(req, res, requestId))) return
    const session = await submitQqtPremiumBroadband(String(req.params.id), req.body || {})
    res.json({ ok: true, data: { session }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

router.post('/sessions/:id/sms/send', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    if (!(await requireSession(req, res, requestId))) return
    const session = await sendQqtPremiumBroadbandSms(String(req.params.id))
    res.json({ ok: true, data: { session }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

router.post('/sessions/:id/sms/verify', async (req: Request, res: Response<ApiResp<unknown>>) => {
  const requestId = crypto.randomUUID()
  try {
    if (!(await requireSession(req, res, requestId))) return
    const session = await verifyQqtPremiumBroadbandSms(String(req.params.id), String(req.body?.smsCode || ''))
    res.json({ ok: true, data: { session }, requestId })
  } catch (error) {
    handleError(res, error, requestId)
  }
})

export default router
