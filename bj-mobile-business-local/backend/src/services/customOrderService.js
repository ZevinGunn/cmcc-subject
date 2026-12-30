import { randomUUID } from 'node:crypto'
import { executePortalActivityStep } from './portalClient.js'
import { config } from '../config.js'
import { requestWithJar } from '../utils/http.js'
import { logEvent } from '../utils/logger.js'

const PENDING_TTL_MS = 15 * 60 * 1000
const COMPLETED_TTL_MS = 10 * 60 * 1000
const pendingOrders = new Map()
const completedOrders = new Map()
const running = new Set()
const trafficInitializations = new Map()
const TRAFFIC_PACKAGE_CODE = 'HCLLFF26'
const TRAFFIC_REFERER = '/nwt/portal/enjoyTrafficDoubling'

const codePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const optionalContentFields = [
  'packageName',
  'productShowName',
  'pitemShowName',
  'productSendUrl',
  'pitemSendUrl',
  'prodValue',
  'isQd2018',
]
const blockedExtraKeys = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'packageId',
  'packageCode',
  'productShowCode',
  'pitemShowCode',
])

function failure(message, errorCode, raw = null) {
  return { ok: false, message, errorCode, raw }
}

function cleanText(value, maxLength = 200) {
  return String(value ?? '').trim().slice(0, maxLength)
}

function requireCode(value, label) {
  const text = cleanText(value, 128)
  if (!text) return failure(`请输入${label}`, 'CUSTOM_ORDER_CONFIG_REQUIRED', { field: label })
  if (!codePattern.test(text)) return failure(`${label}格式不正确`, 'CUSTOM_ORDER_CONFIG_INVALID', { field: label })
  return { ok: true, data: text }
}

function normalizeExtraContent(value) {
  if (value == null || value === '') return { ok: true, data: {} }
  let input = value
  if (typeof value === 'string') {
    try {
      input = JSON.parse(value)
    } catch {
      return failure('高级字段不是有效 JSON', 'CUSTOM_ORDER_EXTRA_INVALID')
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('高级字段必须是 JSON 对象', 'CUSTOM_ORDER_EXTRA_INVALID')
  }
  const entries = Object.entries(input)
  if (entries.length > 30) return failure('高级字段不能超过30项', 'CUSTOM_ORDER_EXTRA_INVALID')
  const output = {}
  for (const [key, item] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || blockedExtraKeys.has(key)) {
      return failure(`高级字段 ${key} 不允许使用`, 'CUSTOM_ORDER_EXTRA_INVALID')
    }
    if (!['string', 'number', 'boolean'].includes(typeof item) && item !== null) {
      return failure(`高级字段 ${key} 仅支持简单值`, 'CUSTOM_ORDER_EXTRA_INVALID')
    }
    output[key] = typeof item === 'string' ? item.slice(0, 1000) : item
  }
  return { ok: true, data: output }
}

export function normalizeCustomOrderConfig(input = {}, options = {}) {
  const packageId = requireCode(input.packageId, '活动策划ID')
  if (!packageId.ok) return packageId
  const packageCode = requireCode(input.packageCode, '活动编码')
  if (!packageCode.ok) return packageCode
  const pitemShowCode = requireCode(input.pitemShowCode || 'KT', '资源动作编码')
  if (!pitemShowCode.ok) return pitemShowCode
  const productShowCodeText = cleanText(input.productShowCode, 128)
  if (productShowCodeText && !codePattern.test(productShowCodeText)) {
    return failure('资源编码格式不正确', 'CUSTOM_ORDER_CONFIG_INVALID', { field: 'productShowCode' })
  }
  const proType = cleanText(input.proType, 128)
  if (proType && !codePattern.test(proType)) return failure('初始化类型格式不正确', 'CUSTOM_ORDER_CONFIG_INVALID', { field: 'proType' })
  if (!productShowCodeText && !proType && input.packageCode !== TRAFFIC_PACKAGE_CODE && options.requireProduct !== false) {
    return failure('请输入资源编码，或提供初始化类型自动获取', 'CUSTOM_ORDER_PRODUCT_REQUIRED')
  }
  const extra = normalizeExtraContent(input.extraContent)
  if (!extra.ok) return extra
  const normalized = {
    activityName: cleanText(input.activityName, 100) || packageCode.data,
    proType,
    operType: 'commitProductNew',
    packageId: packageId.data,
    packageCode: packageCode.data,
    productShowCode: productShowCodeText,
    pitemShowCode: pitemShowCode.data,
    mtOtherParams: cleanText(input.mtOtherParams, 1000),
    extraContent: extra.data,
    ...(packageCode.data === TRAFFIC_PACKAGE_CODE && input.trafficParameterSource === 'manual' ? { trafficParameterSource: 'manual' } : {}),
  }
  for (const key of optionalContentFields) {
    if (input[key] !== undefined && input[key] !== null && String(input[key]) !== '') {
      normalized[key] = typeof input[key] === 'boolean' ? input[key] : cleanText(input[key], 1000)
    }
  }
  return { ok: true, data: normalized }
}

export function buildCompositePayload(config) {
  const content = {
    packageId: config.packageId,
    packageCode: config.packageCode,
    productShowCode: config.productShowCode,
    pitemShowCode: config.pitemShowCode || 'KT',
  }
  if (config.mtOtherParams) content.mtOtherParams = config.mtOtherParams
  for (const key of optionalContentFields) {
    if (config[key] !== undefined && config[key] !== '') content[key] = config[key]
  }
  Object.assign(content, config.extraContent || {})
  return { common: { operType: config.operType || 'commitProductNew' }, body: { content } }
}

function unwrapData(value) {
  let current = value
  for (let depth = 0; depth < 3; depth += 1) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) break
    if ('resultCode' in current || 'result' in current || 'resType' in current || 'smsType' in current) break
    if (!current.data || current.data === current) break
    current = current.data
  }
  return current
}

function portalBusinessCode(result) {
  return result?.raw?.code || result?.data?.code || ''
}

function portalMessage(result, fallback) {
  let message = result?.message || fallback
  for (const item of responseRecords(result?.raw ?? result?.data)) {
    message = item.resultDesc || item.message || item.msg || message
  }
  return cleanText(message, 500)
}

function responseRecords(value) {
  const records = []
  for (let depth = 0; depth < 6 && value && typeof value === 'object' && !Array.isArray(value); depth += 1) {
    records.push(value)
    value = value.data
  }
  return records
}

const successCodes = new Set(['bizSuccess', 'success', '00000', '00', '0'])

function rejectedResponse(result) {
  return responseRecords(result?.raw ?? result?.data).some((item) => item.success === false
    || [item.code, item.resultCode, /^\d+$/.test(String(item.result)) ? item.result : undefined].some((code) => code !== undefined && code !== null && String(code) !== '' && !successCodes.has(String(code))))
}

function publicResponse(result) {
  return sanitizeActivityValue(result?.raw ?? result?.data ?? null)
}

function responseCode(result) {
  return responseRecords(result?.raw ?? result?.data)
    .map((item) => item.resultCode ?? item.code).filter((code) => code !== undefined && code !== null && String(code) !== '').at(-1) ?? result?.errorCode ?? ''
}

const blockedActivityField = /(?:mobile|phone|account|token|authorization|cookie|key|secret|password|captcha|identity|idcard|cert|artifact|xebtxibt)/i

function sanitizeActivityValue(value, depth = 0) {
  if (depth > 6) return undefined
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value
  if (typeof value === 'string') return value.replace(/([?&]XEbtxIBt=)[^&\s"'<>]*/gi, '$1[REDACTED]').slice(0, 5000)
  if (Array.isArray(value)) {
    return value.slice(0, 100)
      .map((item) => sanitizeActivityValue(item, depth + 1))
      .filter((item) => item !== undefined)
  }
  if (!value || typeof value !== 'object') return undefined
  const output = {}
  for (const [key, item] of Object.entries(value).slice(0, 200)) {
    if (blockedActivityField.test(key)) continue
    const safe = sanitizeActivityValue(item, depth + 1)
    if (safe !== undefined) output[key.slice(0, 128)] = safe
  }
  return output
}

function publicActivityInfo(data) {
  const source = unwrapData(data) || {}
  const fields = ['resultCode', 'feeRange', 'planFee', 'plan_fee', 'LL', 'voice', 'WY', 'productCode', 'productName', 'productDesc', 'productCrtDate']
  const info = {}
  for (const key of fields) {
    if (source[key] !== undefined && source[key] !== null) info[key] = source[key]
  }
  return { ...info, raw: sanitizeActivityValue(source) || {} }
}

async function initializeTrafficDoubling(session, executeStep) {
  cleanupStores()
  // A failed refresh must invalidate the previous account-specific offer.
  trafficInitializations.delete(session.id)
  const result = await executeStep(session, {
    method: 'POST',
    path: '/portal-bff/api/mPersonBusi/v1.0/HCLLFFInitData',
    refererPath: TRAFFIC_REFERER,
    emptyBody: true,
  })
  const records = responseRecords(result.raw ?? result.data)
  if (!result.ok || records.some((item) => item.success === false || (item.code && !successCodes.has(String(item.code))))) {
    return failure(portalMessage(result, '欢畅流量翻番活动初始化失败'), result.errorCode || 'CUSTOM_ORDER_INIT_FAILED', publicResponse(result))
  }
  const activityInfo = publicActivityInfo(result.data ?? result.raw)
  const productShowCode = cleanText(activityInfo.productCode, 128)
  const planFee = cleanText(activityInfo.plan_fee, 40)
  const canAttempt = codePattern.test(productShowCode) && /^\d+(?:\.\d{1,2})?$/.test(planFee)
  const orderConfig = canAttempt ? {
    packageId: '55412', packageCode: TRAFFIC_PACKAGE_CODE, pitemShowCode: 'KT',
    productShowCode, mtOtherParams: `1-${planFee}`,
  } : null
  if (orderConfig) trafficInitializations.set(session.id, { ...orderConfig, createdAt: Date.now() })
  return {
    ok: true,
    data: {
      activityInfo,
      eligible: String(activityInfo.resultCode) === '00',
      alreadyOrdered: String(activityInfo.resultCode) === '11',
      canAttempt,
      orderConfig,
      response: publicResponse(result),
      message: portalMessage(result, ''),
      readinessMessage: canAttempt ? '' : '初始化缺少有效的 productCode 或 plan_fee，请选择档位并填写承诺消费金额，或重新查询活动。',
    },
  }
}

export async function initializeCustomOrder(session, input = {}, executeStep = executePortalActivityStep) {
  if (input.packageCode === TRAFFIC_PACKAGE_CODE) return initializeTrafficDoubling(session, executeStep)
  const proType = requireCode(input.proType, '初始化类型')
  if (!proType.ok) return proType
  const result = await executeStep(session, {
    method: 'POST',
    path: '/portal-bff/api/initMobilePro/v1.0/initMProductCommonData',
    query: { proType: proType.data },
    body: { proType: proType.data },
  })
  if (!result.ok || result.raw?.success === false) return failure(portalMessage(result, '活动信息初始化失败'), result.errorCode || 'CUSTOM_ORDER_INIT_FAILED', publicResponse(result))
  const activityInfo = publicActivityInfo(result.data)
  return {
    ok: true,
    data: {
      activityInfo,
      eligible: activityInfo.resultCode === '00',
      alreadyOrdered: activityInfo.resultCode === '33',
      message:
        activityInfo.resultCode === '00'
          ? '活动信息读取成功，可使用返回的资源编码进行订购。'
          : activityInfo.resultCode === '33'
            ? '当前号码已办理该活动。'
            : '当前号码未返回可办理资源，仍可手动填写资源编码尝试提交。',
    },
  }
}

export function previewCustomOrder(input = {}) {
  const normalized = normalizeCustomOrderConfig(input)
  if (!normalized.ok) return normalized
  return {
    ok: true,
    data: {
      activityName: normalized.data.activityName,
      payload: buildCompositePayload(normalized.data),
    },
  }
}

export async function loadFlyCardUsage(session) {
  const url = new URL('/m/jztj/sytc5GQQTLevel.action', config.portalOrigin)
  if (session.wafToken) url.searchParams.set('XEbtxIBt', session.wafToken)
  const startedAt = Date.now()
  try {
    const response = await requestWithJar({
      jar: session.jar,
      url: url.toString(),
      method: 'POST',
      headers: {
        'User-Agent': config.userAgent,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: config.portalOrigin,
        Referer: `${config.portalOrigin}/m/jsp/2025Mobile/8y4g/index.jsp`,
        'X-Requested-With': 'XMLHttpRequest',
      },
      data: '',
    })
    let payload = response.data
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload)
      } catch {
        payload = null
      }
    }
    const valid = response.status >= 200 && response.status < 300 && payload && typeof payload === 'object'
    const voiceMinutes = Number.parseInt(String(payload?.ATTR_VALUE ?? ''), 10)
    const dataMb = Number.parseInt(String(payload?.ATTR_VALUE1 ?? ''), 10)
    const available = valid && Number.isFinite(voiceMinutes) && Number.isFinite(dataMb)
    await logEvent('customOrder:fly-card-usage', {
      sessionId: session.id,
      status: response.status,
      available,
      durationMs: Date.now() - startedAt,
    })
    return {
      ok: true,
      data: {
        available,
        ...(available ? {
          previousMonthVoiceMinutes: voiceMinutes,
          previousMonthDataMb: dataMb,
          previousMonthDataDisplay: cleanText(payload.ATTR_VALUE2, 80),
          eligibilityFlag: cleanText(payload.boo, 20),
        } : {}),
        message: available ? '已读取上月语音和流量用量。' : '未读取到上月用量，仍可核对套餐后尝试办理。',
      },
    }
  } catch (error) {
    await logEvent('customOrder:fly-card-usage', {
      sessionId: session.id,
      status: 0,
      available: false,
      durationMs: Date.now() - startedAt,
      errorCode: cleanText(error?.code, 80) || 'FLY_CARD_USAGE_REQUEST_FAILED',
    })
    return {
      ok: true,
      data: {
        available: false,
        message: '上月用量查询暂不可用，仍可核对套餐后尝试办理。',
      },
    }
  }
}

function cleanupStores() {
  const now = Date.now()
  for (const [id, value] of pendingOrders) if (now - value.createdAt > PENDING_TTL_MS) pendingOrders.delete(id)
  for (const [id, value] of completedOrders) if (now - value.completedAt > COMPLETED_TTL_MS) completedOrders.delete(id)
  for (const [id, value] of trafficInitializations) if (now - value.createdAt > PENDING_TTL_MS) trafficInitializations.delete(id)
}

async function runPortalStep(session, name, step, executionId, executeStep = executePortalActivityStep) {
  const startedAt = Date.now()
  const result = await executeStep(session, step)
  await logEvent('customOrder:step', {
    executionId,
    sessionId: session.id,
    step: name,
    method: step.method,
    path: step.path,
    ok: result.ok,
    status: result.status || 0,
    businessCode: portalBusinessCode(result),
    durationMs: Date.now() - startedAt,
  })
  return result
}

function isSmsRequired(result) {
  return responseRecords(result?.raw ?? result?.data).some((item) => ['need_sms_check', 'smsVerification'].includes(item.code) || Boolean(item.smsType))
}

function smsContextFrom(result, config) {
  const data = unwrapData(result.data) || {}
  const responseSmsType = cleanText(data.smsType, 80)
  return {
    smsType: responseSmsType || 'need_sms_check_v1',
    smsTypeSource: responseSmsType ? 'compositeCommit_response' : 'backend_fallback',
    typeKey: cleanText(data.typeKey, 500),
    productItemName: cleanText(data.productItemName, 300) || config.activityName,
    productItemDesc: cleanText(data.productItemDesc, 3000),
    busiTime: cleanText(data.busiTime, 300),
  }
}

function smsTransportForType(smsType) {
  const useV2 = smsType === 'need_sms_check_v2'
  return {
    path: useV2 ? '/portal-bff/api/mtsms/v1.0/sendDXSMSV2' : '/portal-bff/api/mtsms/v1.0/sendDXSMS',
    queryMode: useV2 ? 'clear' : 'encrypted',
  }
}

function knownSmsInputRule(packageCode) {
  return packageCode === 'JFBXHY' ? 'first5_last1_from_8_or_direct_6' : 'direct_6_only'
}

function buildSmsContextAudit(config, sms, result, context = {}) {
  const transport = smsTransportForType(sms.smsType)
  return {
    executionId: context.executionId,
    orderId: context.orderId,
    source: 'compositeCommit',
    phase: context.allowSms === false ? 'after_sms_verification' : 'initial_commit',
    packageId: config.packageId,
    packageCode: config.packageCode,
    productShowCode: config.productShowCode,
    pitemShowCode: config.pitemShowCode,
    mtOtherParamsPresent: Boolean(config.mtOtherParams),
    portalBusinessCode: portalBusinessCode(result),
    smsType: sms.smsType,
    smsTypeSource: sms.smsTypeSource,
    smsSendPath: transport.path,
    smsQueryMode: transport.queryMode,
    smsContextHandlePresent: Boolean(sms.typeKey),
    smsContextHandleLength: sms.typeKey.length,
    productItemDescLength: sms.productItemDesc.length,
    businessTimePresent: Boolean(sms.busiTime),
    knownInputRule: knownSmsInputRule(config.packageCode),
  }
}

function publicSmsContext(context) {
  return {
    smsType: context.smsType,
    productItemName: context.productItemName,
    productItemDesc: context.productItemDesc,
    busiTime: context.busiTime,
    hasProductKey: Boolean(context.typeKey),
  }
}

async function queryOrderResult(session, executionId, executeStep = executePortalActivityStep, config = {}) {
  const result = await runPortalStep(
    session,
    'result',
    { method: 'POST', path: '/portal-bff/api/pcConsole/v1.0/showBLJG', body: {}, ...(config.packageCode === TRAFFIC_PACKAGE_CODE ? { refererPath: TRAFFIC_REFERER } : {}) },
    executionId,
    executeStep,
  )
  return result
}

async function normalizeCommitResult(session, result, context, queryResult = queryOrderResult) {
  const response = publicResponse(result)
  if (!result.ok) return failure(result.message || '统一订购接口调用失败', result.errorCode || 'CUSTOM_ORDER_COMMIT_FAILED', response)
  if (isSmsRequired(result)) {
    const sms = smsContextFrom(result, context.config)
    const orderId = context.orderId || randomUUID()
    await logEvent('customOrder:sms-context', buildSmsContextAudit(context.config, sms, result, { ...context, orderId }))
    if (context.allowSms === false) {
      return failure(
        portalMessage(result, '短信校验后运营商仍要求再次确认，本次办理未完成，请重新发起并核对活动参数。'),
        'CUSTOM_ORDER_SMS_STILL_REQUIRED',
        response,
      )
    }
    if (!sms.typeKey) return failure('短信确认响应缺少产品校验 key', 'CUSTOM_ORDER_SMS_CONTEXT_INVALID', response)
    pendingOrders.set(orderId, {
      orderId,
      sessionId: session.id,
      executionId: context.executionId,
      confirmationId: context.confirmationId,
      config: context.config,
      payload: context.payload,
      sms,
      createdAt: Date.now(),
      smsSentAt: 0,
    })
    return {
      ok: true,
      data: {
        status: 'sms_required',
        orderId,
        sms: publicSmsContext(sms),
        message: portalMessage(result, ''),
        response,
      },
    }
  }
  const data = unwrapData(result.data) || {}
  if (rejectedResponse(result)) {
    return failure(portalMessage(result, '统一订购未被受理'), 'CUSTOM_ORDER_COMMIT_REJECTED', response)
  }
  const resType = cleanText(data.resType, 80)
  const callback = resType === 'showbljg' ? await queryResult(session, context.executionId) : null
  const final = callback || result
  const finalResult = sanitizeActivityValue(unwrapData(final.data) ?? final.data ?? null)
  const rejected = rejectedResponse(final)
  const finalResType = cleanText(finalResult?.resType, 80)
  // A transport/business envelope alone does not confirm a completed order.
  const confirmed = ['success', 'successNew', 'spring'].includes(finalResType)
    || (!finalResType && finalResult?.resultCode !== undefined && successCodes.has(String(finalResult.resultCode)))
  return {
    ok: true,
    data: {
      status: 'accepted',
      accepted: true,
      success: Boolean(final.ok) && !rejected && confirmed,
      uncertain: !final.ok || (!rejected && !confirmed),
      executionId: context.executionId,
      resType: finalResult?.resType || resType,
      code: responseCode(final),
      result: finalResult,
      response,
      ...(callback ? { resultResponse: publicResponse(callback), resultStatus: callback.status || 0 } : {}),
      message: portalMessage(final, ''),
    },
  }
}

export async function submitCustomOrder(session, input = {}, options = {}) {
  cleanupStores()
  if (options.agreed !== true) return failure('请确认已核对活动策划和资源信息', 'CUSTOM_ORDER_AGREEMENT_REQUIRED')
  const confirmationId = cleanText(options.confirmationId, 80)
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(confirmationId)) return failure('订购确认标识无效', 'CUSTOM_ORDER_CONFIRMATION_INVALID')
  const completedKey = `${session.id}:${confirmationId}`
  const previous = completedOrders.get(completedKey)
  if (previous) return { ...previous.result, idempotent: true }
  const lockKey = `${session.id}:custom-order`
  if (running.has(lockKey)) return failure('当前账号有一笔自定义订购正在处理', 'CUSTOM_ORDER_ALREADY_RUNNING')

  const normalized = normalizeCustomOrderConfig(input)
  if (!normalized.ok) return normalized
  const executeStep = options.executeStep || executePortalActivityStep
  running.add(lockKey)
  const executionId = randomUUID()
  try {
    let config = normalized.data
    if (config.packageCode === TRAFFIC_PACKAGE_CODE) {
      if (config.packageId !== '55412' || config.pitemShowCode !== 'KT'
        || Object.keys(config.extraContent).length || optionalContentFields.some((key) => config[key] !== undefined)) {
        return failure('欢畅流量翻番的活动策划ID、动作编码和提交字段为固定值', 'TRAFFIC_INITIALIZATION_MISMATCH')
      }
      if (config.trafficParameterSource === 'manual') {
        const planFee = config.mtOtherParams.startsWith('1-') ? config.mtOtherParams.slice(2) : ''
        if (!config.productShowCode || planFee.length > 40 || !/^\d+(?:\.\d{1,2})?$/.test(planFee)) {
          return failure('请选择或填写有效的 productCode，并填写非负金额 plan_fee（最多两位小数）', 'TRAFFIC_PARAMETERS_REQUIRED')
        }
      } else {
        const initialized = trafficInitializations.get(session.id)
        if (!initialized) return failure('活动参数已过期或不完整，请重新查询，或手动填写并确认订购参数', 'TRAFFIC_INITIALIZATION_REQUIRED')
        if (['productShowCode', 'mtOtherParams'].some((key) => config[key] !== initialized[key])) {
          return failure('订购参数与初始化信息不一致，请使用手动参数模式并重新确认', 'TRAFFIC_INITIALIZATION_MISMATCH')
        }
      }
      config = { ...config, proType: '' }
    }
    if (!config.productShowCode && config.proType) {
      const initialized = await initializeCustomOrder(session, { proType: config.proType })
      if (!initialized.ok) return initialized
      const productCode = cleanText(initialized.data.activityInfo.productCode, 128)
      if (!productCode) return failure('初始化未返回可订资源编码，请手动填写 productShowCode', 'CUSTOM_ORDER_PRODUCT_NOT_FOUND')
      config = { ...config, productShowCode: productCode }
    }
    const payload = buildCompositePayload(config)
    await logEvent('customOrder:submit:start', {
      executionId,
      sessionId: session.id,
      activityName: config.activityName,
      packageId: config.packageId,
      packageCode: config.packageCode,
      productShowCode: config.productShowCode,
    })
    const commit = await runPortalStep(
      session,
      'commit',
      { method: 'POST', path: '/portal-bff/api/sjyw/biz/core/v1.0/compositeCommit', body: payload, ...(config.packageCode === TRAFFIC_PACKAGE_CODE ? { refererPath: TRAFFIC_REFERER } : {}) },
      executionId,
      executeStep,
    )
    const result = await normalizeCommitResult(session, commit, { executionId, confirmationId, config, payload },
      (current, id) => queryOrderResult(current, id, executeStep, config))
    if (result.ok && result.data.status === 'accepted') completedOrders.set(completedKey, { completedAt: Date.now(), result })
    return result
  } finally {
    running.delete(lockKey)
  }
}

function requirePendingOrder(session, orderId) {
  cleanupStores()
  const pending = pendingOrders.get(cleanText(orderId, 80))
  if (!pending || pending.sessionId !== session.id) return failure('短信确认订单不存在或已过期', 'CUSTOM_ORDER_PENDING_NOT_FOUND')
  return { ok: true, data: pending }
}

export function discardCustomOrder(session, orderId) {
  const found = requirePendingOrder(session, orderId)
  if (!found.ok) return found
  const pending = found.data
  if (running.has(`${session.id}:custom-order-sms`)) {
    return failure('订购验证码正在处理中，暂不能修改参数', 'CUSTOM_ORDER_ALREADY_RUNNING')
  }
  pendingOrders.delete(pending.orderId)
  return { ok: true, data: { discarded: true } }
}

export async function sendCustomOrderSms(session, orderId, executeStep = executePortalActivityStep) {
  const found = requirePendingOrder(session, orderId)
  if (!found.ok) return found
  const pending = found.data
  if (pending.smsSentAt && Date.now() - pending.smsSentAt < 55 * 1000) {
    return failure('短信发送过于频繁，请稍后再试', 'CUSTOM_ORDER_SMS_TOO_FREQUENT')
  }
  const transport = smsTransportForType(pending.sms.smsType)
  const step = {
    method: 'GET',
    path: transport.path,
    queryMode: transport.queryMode,
    query: { productKey: pending.sms.typeKey, mtOtherParams: pending.config.mtOtherParams },
    ...(pending.config.packageCode === TRAFFIC_PACKAGE_CODE ? { refererPath: TRAFFIC_REFERER } : {}),
  }
  const result = await runPortalStep(session, 'sms-send', step, pending.executionId, executeStep)
  const success = result.ok && !rejectedResponse(result)
  await logEvent('customOrder:sms-send', {
    executionId: pending.executionId,
    orderId: pending.orderId,
    packageCode: pending.config.packageCode,
    smsType: pending.sms.smsType,
    smsSendPath: transport.path,
    smsQueryMode: transport.queryMode,
    success,
    businessCode: portalBusinessCode(result),
  })
  if (!success) {
    return failure(portalMessage(result, '短信验证码发送失败'), result.errorCode || 'CUSTOM_ORDER_SMS_SEND_FAILED', publicResponse(result))
  }
  pending.smsSentAt = Date.now()
  return { ok: true, data: { sent: true, message: portalMessage(result, ''), response: publicResponse(result) } }
}

function normalizeSmsVerificationCode(value, packageCode) {
  const code = cleanText(value, 10)
  if (/^\d{6}$/.test(code)) return code
  if (packageCode === 'JFBXHY' && /^\d{8}$/.test(code)) return `${code.slice(0, 5)}${code.slice(-1)}`
  return ''
}

function buildSmsVerificationAudit(value, packageCode) {
  const input = cleanText(value, 10)
  const normalized = normalizeSmsVerificationCode(input, packageCode)
  return {
    inputLength: input.length,
    normalizedLength: normalized.length,
    transformRule: normalized ? (input.length === 8 ? 'first5_last1' : 'direct_6') : 'rejected',
  }
}

export async function verifyCustomOrderSms(session, orderId, smsCode, executeStep = executePortalActivityStep) {
  const found = requirePendingOrder(session, orderId)
  if (!found.ok) return found
  const pending = found.data
  const code = normalizeSmsVerificationCode(smsCode, pending.config.packageCode)
  await logEvent('customOrder:sms-verify-input', {
    executionId: pending.executionId,
    orderId: pending.orderId,
    packageCode: pending.config.packageCode,
    smsType: pending.sms.smsType,
    knownInputRule: knownSmsInputRule(pending.config.packageCode),
    ...buildSmsVerificationAudit(smsCode, pending.config.packageCode),
  })
  if (!code) {
    return failure(pending.config.packageCode === 'JFBXHY' ? '请输入短信中的8位验证密码，或截取后的6位验证码' : '请输入6位短信验证码', 'CUSTOM_ORDER_SMS_CODE_INVALID')
  }
  const lockKey = `${session.id}:custom-order-sms`
  if (running.has(lockKey)) return failure('短信确认正在处理中，请勿重复提交', 'CUSTOM_ORDER_ALREADY_RUNNING')
  running.add(lockKey)
  try {
    const checked = await runPortalStep(
      session,
      'sms-check',
      {
        method: 'GET',
        path: '/portal-bff/api/mtsms/v1.0/checkDxCodeForMT',
        ...(pending.config.packageCode === TRAFFIC_PACKAGE_CODE ? { refererPath: TRAFFIC_REFERER } : {}),
        query: {
          smsCode: code,
          productKey: pending.sms.typeKey,
          mtOtherParams: pending.config.mtOtherParams,
        },
      },
      pending.executionId,
      executeStep,
    )
    const checkedData = unwrapData(checked.data) || {}
    const portalResult = cleanText(checkedData.result || checkedData.data?.result, 80)
    const success = checked.ok && !rejectedResponse(checked) && portalResult === '00000'
    await logEvent('customOrder:sms-verify-result', {
      executionId: pending.executionId,
      orderId: pending.orderId,
      packageCode: pending.config.packageCode,
      smsType: pending.sms.smsType,
      success,
      requestOk: checked.ok,
      portalResult,
      businessCode: portalBusinessCode(checked),
    })
    if (!checked.ok) return failure(checked.message || '短信验证码校验失败', checked.errorCode || 'CUSTOM_ORDER_SMS_CHECK_FAILED', publicResponse(checked))
    if (!success) {
      return failure(portalMessage(checked, '短信验证码不正确，请重新输入'), 'CUSTOM_ORDER_SMS_MISMATCH', publicResponse(checked))
    }
    const commit = await runPortalStep(
      session,
      'commit-after-sms',
      { method: 'POST', path: '/portal-bff/api/sjyw/biz/core/v1.0/compositeCommit', body: pending.payload, ...(pending.config.packageCode === TRAFFIC_PACKAGE_CODE ? { refererPath: TRAFFIC_REFERER } : {}) },
      pending.executionId,
      executeStep,
    )
    const result = await normalizeCommitResult(session, commit, { ...pending, allowSms: false },
      (current, id) => queryOrderResult(current, id, executeStep, pending.config))
    if (result.ok && result.data.status === 'accepted') {
      pendingOrders.delete(pending.orderId)
      completedOrders.set(`${session.id}:${pending.confirmationId}`, { completedAt: Date.now(), result })
    }
    return result
  } finally {
    running.delete(lockKey)
  }
}

export const customOrderInternals = {
  unwrapData,
  publicActivityInfo,
  isSmsRequired,
  normalizeExtraContent,
  normalizeSmsVerificationCode,
  buildSmsContextAudit,
  buildSmsVerificationAudit,
  knownSmsInputRule,
  smsTransportForType,
  sanitizeActivityValue,
  normalizeCommitResult,
}
