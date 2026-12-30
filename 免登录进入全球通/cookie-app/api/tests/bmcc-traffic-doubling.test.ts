import test from 'node:test'
import assert from 'node:assert/strict'
import {
  __test__, assertBmccActivityOrderSessionAccess, BmccActivityOrderError,
  createBmccActivityOrderSession, sendBmccActivityLoginSms, loginBmccActivityOrderSession,
  loadBmccActivityInfo, submitBmccActivityOrder, sendBmccActivityOrderSms,
  confirmBmccActivityOrder, readBmccActivityOrderSession, updateBmccActivityOrderRequest,
  deleteBmccActivityOrderSession,
} from '../services/bmccActivityOrder.js'

const preset = __test__.resolveBmccActivityConfig({ activityName: 'enjoyTrafficDoubling' })
const rawInit = { code: 'bizSuccess', data: { resultCode: '11', productCode: 'MOCK_PRODUCT', plan_fee: '88.50', productDesc: '10|200' } }
const initialization = {
  activityInfo: { ...rawInit.data, raw: rawInit.data }, eligible: false, alreadyOrdered: true,
  canAttempt: true, response: rawInit, message: '当前号码已办理',
}

test('binds the account offer, preserves SMS/commit callbacks and allows retrying a wrong SMS code', async (t) => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  let verification = 0
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ path, body })
    let data: unknown
    if (path.endsWith('/auth/session')) data = { session: { id: 'mock-remote-session' } }
    else if (path.endsWith('/auth/captcha')) data = { image: 'mock-image' }
    else if (/\/auth\/(prepare|send-sms|login)$/.test(path)) data = {}
    else if (path.endsWith('/custom-orders/initialize')) {
      assert.equal((body.config as Record<string, unknown>).packageCode, 'HCLLFF26')
      data = { initialization }
    } else if (path.endsWith('/custom-orders/submit')) {
      assert.deepEqual(body.config, {
        activityName: '欢畅流量翻番活动', packageId: '55412', packageCode: 'HCLLFF26',
        pitemShowCode: 'KT', productShowCode: 'MOCK_PRODUCT', mtOtherParams: '1-88.50',
      })
      data = { order: { status: 'sms_required', orderId: 'mock-order', message: '请验证订购短信', response: { code: 'need_sms_check' }, sms: { smsType: 'need_sms_check_v1' } } }
    } else if (path.endsWith('/sms/send')) data = { sms: { message: '发送成功', response: { data: { result: '00000' } } } }
    else if (path.endsWith('/sms/verify')) {
      verification += 1
      if (verification === 1) return Response.json({ ok: false, errorCode: 'CUSTOM_ORDER_SMS_MISMATCH', message: '验证码错误', raw: { data: { result: '00001', resultDesc: '验证码错误' } } })
      data = { order: { status: 'accepted', success: false, uncertain: false, code: '99', message: '运营商套餐冲突', response: { data: { resType: 'showbljg' } }, resultResponse: { data: { resultCode: '99', resultDesc: '运营商套餐冲突' } } } }
    } else throw new Error(`Unexpected request ${path}`)
    return Response.json({ ok: true, data })
  })
  const session = await createBmccActivityOrderSession({ ownerKey: 'user:mock', phone: '13800138000' })
  try {
    assert.throws(() => assertBmccActivityOrderSessionAccess(session.id, 'user:other'), /无权/)
    await sendBmccActivityLoginSms(session.id, 'MOCK')
    await loginBmccActivityOrderSession(session.id, '123456')
    const ready = await loadBmccActivityInfo(session.id, preset)
    assert.equal(ready.config?.productShowCode, 'MOCK_PRODUCT')
    assert.equal(ready.config?.mtOtherParams, '1-88.50')
    assert.equal(ready.activity?.alreadyOrdered, true)
    assert.equal(ready.activity?.canAttempt, true)
    assert.deepEqual(ready.activity?.response, rawInit)
    await submitBmccActivityOrder({ id: session.id, acceptedProtocol: true, confirmationText: '确认订购' })
    const sent = await sendBmccActivityOrderSms(session.id)
    assert.equal(sent.orderSms?.sendMessage, '发送成功')
    assert.deepEqual(sent.orderSms?.sendResponse, { data: { result: '00000' } })
    await assert.rejects(confirmBmccActivityOrder(session.id, '111111'), (error) => error instanceof BmccActivityOrderError && error.code === 'CUSTOM_ORDER_SMS_MISMATCH' && JSON.stringify(error.response).includes('00001'))
    assert.equal(readBmccActivityOrderSession(session.id).stage, 'order_sms_required')
    const finished = await confirmBmccActivityOrder(session.id, '222222')
    assert.equal(finished.stage, 'finished')
    assert.equal(finished.lastResult?.message, '运营商套餐冲突')
    assert.equal(finished.lastResult?.success, false)
    assert.ok(finished.lastResult?.details?.resultResponse)
    await assert.rejects(submitBmccActivityOrder({ id: session.id, acceptedProtocol: true, confirmationText: '确认订购' }), /当前流程状态/)
  } finally { deleteBmccActivityOrderSession(session.id) }
  assert.equal(calls.filter((call) => call.path.endsWith('/custom-orders/submit')).length, 1)
})

test('missing dynamic data can be completed manually, preserving eligibility and raw initialization on refresh', async (t) => {
  let submitted = 0
  const missing = { ...initialization, canAttempt: false, activityInfo: { resultCode: '99' }, readinessMessage: '缺少动态参数' }
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/auth/session')) return Response.json({ ok: true, data: { session: { id: 'mock-remote-two' } } })
    if (path.endsWith('/auth/captcha')) return Response.json({ ok: true, data: { image: '' } })
    if (/\/auth\/(prepare|send-sms|login)$/.test(path)) return Response.json({ ok: true, data: {} })
    if (path.endsWith('/custom-orders/submit')) {
      submitted += 1
      const body = JSON.parse(String(init?.body))
      assert.deepEqual(body.config, {
        activityName: '欢畅流量翻番活动', packageId: '55412', packageCode: 'HCLLFF26', pitemShowCode: 'KT',
        productShowCode: '111602056550', mtOtherParams: '1-88.50', trafficParameterSource: 'manual',
      })
      return Response.json({ ok: true, data: { order: { status: 'accepted', success: false, message: '上游拒绝', response: { code: 'DENIED' } } } })
    }
    assert.ok(path.endsWith('/custom-orders/initialize'))
    return Response.json({ ok: true, data: { initialization: missing } })
  })
  const session = await createBmccActivityOrderSession({ ownerKey: 'user:mock', phone: '13800138000' })
  try {
    await sendBmccActivityLoginSms(session.id, 'MOCK')
    await loginBmccActivityOrderSession(session.id, '123456')
    const ready = await loadBmccActivityInfo(session.id, { ...preset, productShowCode: 'OLD_PRODUCT', mtOtherParams: '1-1' })
    assert.equal(ready.config?.productShowCode, '')
    assert.equal(ready.config?.mtOtherParams, '')
    await assert.rejects(submitBmccActivityOrder({ id: session.id, acceptedProtocol: true, confirmationText: '确认订购' }), /缺少动态参数/)
    const updated = await updateBmccActivityOrderRequest(session.id, preset)
    assert.equal(updated.stage, 'logged_in')
    assert.equal(updated.activity, undefined)
    await loadBmccActivityInfo(session.id, preset)
    const manual = { ...preset, productShowCode: '111602056550', mtOtherParams: '1-88.50', trafficParameterSource: 'manual' as const }
    for (const mtOtherParams of ['', '1-', '1--1', '1-1.001']) {
      await assert.rejects(updateBmccActivityOrderRequest(session.id, { ...manual, mtOtherParams }), /plan_fee/)
    }
    const applied = await updateBmccActivityOrderRequest(session.id, manual)
    assert.equal(applied.stage, 'activity_ready')
    assert.equal(applied.activity?.canAttempt, true)
    assert.equal(applied.activity?.eligible, false)
    assert.deepEqual(applied.activity?.response, rawInit)
    assert.deepEqual(applied.activity?.details, { resultCode: '99' })
    assert.equal(applied.activity?.readinessMessage, '')
    const refreshed = await loadBmccActivityInfo(session.id, manual)
    assert.equal(refreshed.config?.productShowCode, '111602056550')
    assert.equal(refreshed.config?.mtOtherParams, '1-88.50')
    await assert.rejects(submitBmccActivityOrder({ id: session.id, acceptedProtocol: false, confirmationText: '' }), /确认订购/)
    const finished = await submitBmccActivityOrder({ id: session.id, acceptedProtocol: true, confirmationText: '确认订购' })
    assert.equal(finished.lastResult?.success, false)
    assert.equal(finished.lastResult?.message, '上游拒绝')
    assert.equal(submitted, 1)
  } finally { deleteBmccActivityOrderSession(session.id) }
  assert.equal(__test__.resultFromRemote({ accepted: true, status: 'accepted' }).success, false)
})

test('changing a pending manual order discards its SMS context before the new parameters can be submitted', async (t) => {
  const calls: string[] = []
  let failDiscard = true
  let releaseDiscard: () => void = () => undefined
  const discardGate = new Promise<void>((resolve) => { releaseDiscard = resolve })
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    calls.push(`${init?.method || 'GET'} ${path}`)
    let data: unknown = {}
    if (path.endsWith('/auth/session')) data = { session: { id: 'mock-remote-three' } }
    else if (path.endsWith('/auth/captcha')) data = { image: '' }
    else if (path.endsWith('/custom-orders/initialize')) data = { initialization }
    else if (path.endsWith('/custom-orders/submit')) data = { order: { status: 'sms_required', orderId: 'old-manual-order', sms: { smsType: 'need_sms_check_v1' } } }
    else if (path.endsWith('/sms/send')) data = { sms: { message: '已发送', response: { result: '00000' } } }
    else if (init?.method === 'DELETE' && path.endsWith('/old-manual-order')) {
      if (failDiscard) return Response.json({ ok: false, errorCode: 'DISCARD_FAILED', message: '旧上下文撤销失败' })
      await discardGate
    }
    else assert.ok(/\/auth\/(prepare|send-sms|login)$/.test(path) || (init?.method === 'DELETE' && path.endsWith('/old-manual-order')))
    return Response.json({ ok: true, data })
  })
  const session = await createBmccActivityOrderSession({ ownerKey: 'user:mock', phone: '13800138000' })
  try {
    await sendBmccActivityLoginSms(session.id, 'MOCK')
    await loginBmccActivityOrderSession(session.id, '123456')
    await loadBmccActivityInfo(session.id, preset)
    await submitBmccActivityOrder({ id: session.id, acceptedProtocol: true, confirmationText: '确认订购' })
    await sendBmccActivityOrderSms(session.id)
    const config = {
      ...preset, productShowCode: 'CUSTOM_RESOURCE', mtOtherParams: '1-99.00', trafficParameterSource: 'manual',
    } as const
    await assert.rejects(updateBmccActivityOrderRequest(session.id, config), /旧上下文撤销失败/)
    assert.equal(readBmccActivityOrderSession(session.id).stage, 'order_sms_required')
    assert.equal(readBmccActivityOrderSession(session.id).config?.productShowCode, 'MOCK_PRODUCT')
    assert.equal(readBmccActivityOrderSession(session.id).orderSms?.sendMessage, '已发送')
    failDiscard = false
    const updating = updateBmccActivityOrderRequest(session.id, config)
    await assert.rejects(confirmBmccActivityOrder(session.id, '123456'), (error) => error instanceof BmccActivityOrderError && error.code === 'ORDER_IN_PROGRESS')
    await assert.rejects(sendBmccActivityOrderSms(session.id), (error) => error instanceof BmccActivityOrderError && error.code === 'ORDER_IN_PROGRESS')
    releaseDiscard()
    const changed = await updating
    assert.equal(changed.stage, 'activity_ready')
    assert.equal(changed.orderSms, undefined)
    assert.equal(changed.orderSmsCooldownSeconds, 0)
    assert.deepEqual(changed.activity?.response, rawInit)
    assert.ok(calls.some((call) => call.endsWith('DELETE /api/custom-orders/old-manual-order')))
    await assert.rejects(confirmBmccActivityOrder(session.id, '123456'), /当前流程状态/)
    await assert.rejects(sendBmccActivityOrderSms(session.id), /当前流程状态/)
    assert.throws(() => __test__.resolveBmccActivityConfig({ ...preset, packageId: '111602056550' }), /固定/)
  } finally { deleteBmccActivityOrderSession(session.id) }
})
