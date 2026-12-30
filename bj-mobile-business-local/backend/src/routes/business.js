import { Router } from 'express'
import { requireSession } from './portalSession.js'
import { publicSession, saveSessions } from '../services/sessionStore.js'
import { getOnlineUserInfo, initPortalKey, queryPackage, unsubscribePackage } from '../services/portalClient.js'
import { fail, ok } from '../utils/response.js'

const router = Router()

router.post('/init', async (req, res, next) => {
  try {
    const session = requireSession(req, res)
    if (!session) return
    const result = await initPortalKey(session)
    saveSessions()
    if (!result.ok) return fail(res, 200, result.message, 'INIT_PORTAL_KEY_FAILED', { raw: result.raw })
    ok(res, { ...result.data, session: publicSession(session) }, { raw: result.raw })
  } catch (e) {
    next(e)
  }
})

router.post('/user-info', async (req, res, next) => {
  try {
    const session = requireSession(req, res)
    if (!session) return
    const result = await getOnlineUserInfo(session)
    saveSessions()
    if (!result.ok) return fail(res, 200, result.message, 'USER_INFO_FAILED', { raw: result.raw })
    ok(res, { userInfo: result.data, session: publicSession(session) }, { raw: result.raw })
  } catch (e) {
    next(e)
  }
})

router.post('/query', async (req, res, next) => {
  try {
    const session = requireSession(req, res)
    if (!session) return
    const result = await queryPackage(session, {
      pageVersion: String(req.body?.pageVersion || ''),
      bgnMonth: typeof req.body?.bgnMonth === 'string' ? req.body.bgnMonth : '',
      endMonth: typeof req.body?.endMonth === 'string' ? req.body.endMonth : '',
    })
    saveSessions()
    if (!result.ok) return fail(res, 200, result.message, 'QUERY_FAILED', { raw: result.raw })
    ok(res, { business: result.data, session: publicSession(session) }, { raw: result.raw })
  } catch (e) {
    next(e)
  }
})

router.post('/unsubscribe', async (req, res, next) => {
  try {
    const session = requireSession(req, res)
    if (!session) return
    const business = req.body?.business
    if (!business || typeof business !== 'object') return fail(res, 400, '缺少退订业务信息', 'MISSING_BUSINESS')
    const result = await unsubscribePackage(session, business)
    if (!result.ok) return fail(res, 200, result.message, 'UNSUBSCRIBE_FAILED', { raw: result.raw })
    saveSessions()
    ok(res, { result: result.data, session: publicSession(session) }, { raw: result.raw })
  } catch (e) {
    next(e)
  }
})

export default router
