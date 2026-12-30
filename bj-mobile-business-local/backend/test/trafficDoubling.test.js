import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  initializeCustomOrder, submitCustomOrder, sendCustomOrderSms, verifyCustomOrderSms,
} from '../src/services/customOrderService.js'

const preset = { packageId: '55412', packageCode: 'HCLLFF26', pitemShowCode: 'KT' }
const response = (data, rest = {}) => {
  const raw = { success: true, code: 'bizSuccess', data, ...rest }
  return { ok: true, status: 200, data: raw.data, raw }
}
function runner(responses) {
  const calls = []
  return { calls, run: async (_session, step) => {
    calls.push(step)
    assert.ok(responses.length, `unexpected request ${step.path}`)
    return responses.shift()
  } }
}
async function initialize(resultCode = '00', overrides = {}) {
  const session = { id: randomUUID() }
  const mock = runner([response({ resultCode, productCode: 'MOCK_RESOURCE', plan_fee: '128.50', productDesc: '20|100', ...overrides })])
  const result = await initializeCustomOrder(session, preset, mock.run)
  return { session, result, mock, config: { ...preset, ...result.data?.orderConfig } }
}
const options = (executeStep) => ({ agreed: true, confirmationId: randomUUID(), executeStep })

test('initializes the dedicated account offer with an empty POST, retaining its response and exact fee', async () => {
  const { result, mock, config } = await initialize()
  assert.equal(mock.calls[0].path, '/portal-bff/api/mPersonBusi/v1.0/HCLLFFInitData')
  assert.equal(mock.calls[0].emptyBody, true)
  assert.equal(mock.calls[0].body, undefined)
  assert.equal(mock.calls[0].refererPath, '/nwt/portal/enjoyTrafficDoubling')
  assert.equal(result.data.eligible, true)
  assert.equal(result.data.canAttempt, true)
  assert.equal(config.mtOtherParams, '1-128.50')
  assert.equal(result.data.response.data.productDesc, '20|100')
})

test('interprets 11 as already ordered and keeps attempts available when required parameters exist', async () => {
  for (const code of ['11', '99']) {
    const { result } = await initialize(code)
    assert.equal(result.data.alreadyOrdered, code === '11')
    assert.equal(result.data.eligible, false)
    assert.equal(result.data.canAttempt, true)
  }
})

test('does not invent a resource or fee and rejects account, altered, expired and failed-refresh contexts', async () => {
  for (const overrides of [{ productCode: '' }, { plan_fee: '' }, { plan_fee: undefined }, { planFee: 128, plan_fee: null }]) {
    const { result } = await initialize('00', overrides)
    assert.equal(result.data.canAttempt, false)
    assert.equal(result.data.orderConfig, null)
  }
  const { session, config } = await initialize()
  const unexpected = async () => { assert.fail('must not call upstream') }
  assert.equal((await submitCustomOrder({ id: randomUUID() }, config, options(unexpected))).errorCode, 'TRAFFIC_INITIALIZATION_REQUIRED')
  for (const patch of [{ mtOtherParams: '1-1' }, { productShowCode: 'OTHER' }, { packageId: '529' }, { extraContent: { mtOtherParams: '1-1' } }]) {
    assert.equal((await submitCustomOrder(session, { ...config, ...patch }, options(unexpected))).errorCode, 'TRAFFIC_INITIALIZATION_MISMATCH')
  }
  const failed = response(null, { success: false, code: 'LOGIN_EXPIRED', message: '请重新登录' })
  const refreshed = await initializeCustomOrder(session, preset, async () => failed)
  assert.equal(refreshed.message, '请重新登录')
  assert.equal((await submitCustomOrder(session, config, options(unexpected))).errorCode, 'TRAFFIC_INITIALIZATION_REQUIRED')
  const fresh = await initialize()
  const now = Date.now
  try {
    Date.now = () => now() + 16 * 60 * 1000
    assert.equal((await submitCustomOrder(fresh.session, fresh.config, options(unexpected))).errorCode, 'TRAFFIC_INITIALIZATION_REQUIRED')
  } finally { Date.now = now }
})

test('attempts despite a negative eligibility result and exposes the actual commit rejection', async () => {
  const { session, config } = await initialize('99')
  const rejected = response({ reason: 'CONFLICT' }, { code: 'REJECTED', success: false, message: '该号码套餐不匹配' })
  const mock = runner([rejected])
  const result = await submitCustomOrder(session, config, options(mock.run))
  assert.equal(mock.calls.length, 1)
  assert.deepEqual(mock.calls[0].body.body.content, { ...preset, productShowCode: 'MOCK_RESOURCE', mtOtherParams: '1-128.50' })
  assert.equal(result.ok, false)
  assert.equal(result.message, '该号码套餐不匹配')
  assert.deepEqual(result.raw, rejected.raw)
})

test('manual parameters accept all supplied tiers and custom resources without inventing fees or initialization', async () => {
  const codes = ['111602056550', '111602056551', '111602056552', '111602054461', '111602054462', '111602054463', '111602054464', '111602054465', 'CUSTOM_RESOURCE']
  for (const productShowCode of codes) {
    const mock = runner([response({ resultCode: '99', resultDesc: '上游资费不符' })])
    const result = await submitCustomOrder({ id: randomUUID() }, {
      ...preset, productShowCode, mtOtherParams: '1-88.50', trafficParameterSource: 'manual',
    }, options(mock.run))
    assert.equal(mock.calls.length, 1)
    assert.deepEqual(mock.calls[0].body, {
      common: { operType: 'commitProductNew' },
      body: { content: { ...preset, productShowCode, mtOtherParams: '1-88.50' } },
    })
    assert.equal(result.ok, false)
    assert.equal(result.message, '上游资费不符')
    assert.equal(result.raw.data.resultCode, '99')
  }
})

test('manual mode requires valid fee/resource, fixed activity/action and agreement before any upstream request', async () => {
  const session = { id: randomUUID() }
  const unexpected = async () => { assert.fail('must not call upstream') }
  const config = { ...preset, productShowCode: '111602056550', mtOtherParams: '1-88.50', trafficParameterSource: 'manual' }
  for (const patch of [{ productShowCode: '' }, { mtOtherParams: '' }, { mtOtherParams: '1-' }, { mtOtherParams: '1--1' }, { mtOtherParams: '1-NaN' }, { mtOtherParams: '1-88.001' }, { mtOtherParams: '88' }]) {
    assert.equal((await submitCustomOrder(session, { ...config, ...patch }, options(unexpected))).errorCode, 'TRAFFIC_PARAMETERS_REQUIRED')
  }
  for (const patch of [{ packageId: '111602056550' }, { pitemShowCode: 'OTHER' }, { extraContent: { mtOtherParams: '1-1' } }, { productShowName: 'override' }]) {
    assert.equal((await submitCustomOrder(session, { ...config, ...patch }, options(unexpected))).errorCode, 'TRAFFIC_INITIALIZATION_MISMATCH')
  }
  assert.equal((await submitCustomOrder(session, config, { ...options(unexpected), agreed: false })).errorCode, 'CUSTOM_ORDER_AGREEMENT_REQUIRED')
})

test('runs commit, v1 SMS send/check, identical re-commit and showBLJG; prevents replay', async () => {
  const { session, config } = await initialize()
  const mock = runner([
    response({ smsType: 'need_sms_check_v1', typeKey: 'mock-key', productItemName: '欢畅流量翻番活动' }, { code: 'need_sms_check', success: false, message: '请短信确认' }),
    response({ result: '00000', resultDesc: '短信已发送' }),
    response({ result: '00001', resultDesc: '验证码错误' }),
    response({ result: '00000', resultDesc: '校验通过' }),
    response({ resType: 'showbljg' }),
    response({ resType: 'successNew', resultDesc: '运营商办理成功' }),
  ])
  const confirmation = options(mock.run)
  const first = await submitCustomOrder(session, config, confirmation)
  assert.equal(first.data.status, 'sms_required')
  assert.equal(first.data.message, '请短信确认')
  assert.equal(JSON.stringify(first.data).includes('mock-key'), false)
  const orderId = first.data.orderId
  const sent = await sendCustomOrderSms(session, orderId, mock.run)
  assert.equal(sent.data.message, '短信已发送')
  assert.equal((await sendCustomOrderSms(session, orderId, mock.run)).errorCode, 'CUSTOM_ORDER_SMS_TOO_FREQUENT')
  const wrong = await verifyCustomOrderSms(session, orderId, '123456', mock.run)
  assert.equal(wrong.errorCode, 'CUSTOM_ORDER_SMS_MISMATCH')
  assert.equal(wrong.raw.data.resultDesc, '验证码错误')
  const finished = await verifyCustomOrderSms(session, orderId, '654321', mock.run)
  assert.equal(finished.data.success, true)
  assert.equal(finished.data.message, '运营商办理成功')
  assert.equal(finished.data.response.data.resType, 'showbljg')
  assert.equal(finished.data.resultResponse.data.resType, 'successNew')
  assert.deepEqual(mock.calls[0].body, mock.calls[4].body)
  assert.deepEqual(mock.calls[1].query, { productKey: 'mock-key', mtOtherParams: '1-128.50' })
  assert.deepEqual(mock.calls[3].query, { smsCode: '654321', productKey: 'mock-key', mtOtherParams: '1-128.50' })
  assert.ok(mock.calls.every((call) => call.refererPath === '/nwt/portal/enjoyTrafficDoubling'))
  assert.equal((await submitCustomOrder(session, config, confirmation)).idempotent, true)
  assert.equal((await verifyCustomOrderSms(session, orderId, '654321', mock.run)).errorCode, 'CUSTOM_ORDER_PENDING_NOT_FOUND')
  assert.equal(mock.calls.length, 6)
})

test('manual configuration after incomplete initialization runs SMS and callback with the exact chosen parameters', async () => {
  const { session } = await initialize('99', { productCode: '', plan_fee: '' })
  const config = { ...preset, productShowCode: '111602054465', mtOtherParams: '1-0.00', trafficParameterSource: 'manual' }
  const mock = runner([
    response({ typeKey: 'manual-key', smsType: 'need_sms_check_v1' }, { code: 'need_sms_check', success: false }),
    response({ result: '00000', resultDesc: '短信已发送' }),
    response({ result: '00000', resultDesc: '校验通过' }),
    response({ resType: 'showbljg' }),
    response({ resultCode: '99', resultDesc: '运营商拒绝本档位' }),
  ])
  const first = await submitCustomOrder(session, config, options(mock.run))
  await sendCustomOrderSms(session, first.data.orderId, mock.run)
  const result = await verifyCustomOrderSms(session, first.data.orderId, '123456', mock.run)
  assert.deepEqual(mock.calls[0].body, mock.calls[3].body)
  assert.deepEqual(mock.calls[1].query, { productKey: 'manual-key', mtOtherParams: '1-0.00' })
  assert.equal(result.data.success, false)
  assert.equal(result.data.message, '运营商拒绝本档位')
  assert.equal(result.data.resultResponse.data.resultCode, '99')
})

test('retains SMS send failure, callback failure and ambiguous HTTP 200 without false success', async () => {
  const { session, config } = await initialize()
  const mock = runner([
    response({ typeKey: 'mock-key' }, { code: 'need_sms_check', success: false }),
    response({ result: '00001', resultDesc: '请稍后发送' }),
  ])
  const pending = await submitCustomOrder(session, config, options(mock.run))
  const send = await sendCustomOrderSms(session, pending.data.orderId, mock.run)
  assert.equal(send.ok, false)
  assert.equal(send.message, '请稍后发送')
  for (const [final, expected] of [
    [response({ resultCode: '99', resultDesc: '办理失败' }), { success: false, uncertain: false }],
    [response({ resultDesc: '请求已接收' }), { success: false, uncertain: true }],
    [{ ok: false, status: 0, raw: { responseReceived: false }, message: '网络中断' }, { success: false, uncertain: true }],
  ]) {
    const next = runner([response({ resType: 'showbljg' }), final])
    const result = await submitCustomOrder(session, config, options(next.run))
    assert.equal(result.data.success, expected.success)
    assert.equal(result.data.uncertain, expected.uncertain)
    assert.deepEqual(result.data.resultResponse, final.raw)
  }
})
