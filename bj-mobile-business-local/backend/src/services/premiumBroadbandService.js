import { executePortalActivityStep } from './portalClient.js'

const API_BASE = '/portal-bff/api/ajybz/v1.0'
const RESULT_PATH = '/portal-bff/api/pcConsole/v1.0/showBLJG'
const REFERER_PATH = '/nwt/portal/qqtzxBroadbandOrder'
const SMS_API_BASE = '/portal-bff/api/avoidLogin/smsVerification/v1.0'
const SMS_REFERER_PATH = '/nwt/portal/smsVerification'

function failure(message, errorCode) {
  return { ok: false, message, errorCode }
}

function cleanText(value, maxLength = 500) {
  return String(value ?? '').trim().slice(0, maxLength)
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function responseValue(result) {
  return result?.raw ?? result?.data ?? null
}

function businessRecords(value) {
  const records = []
  for (let depth = 0; depth < 6 && object(value); depth += 1) {
    records.push(value)
    value = value.data
  }
  return records
}

function nestedBusinessData(value) {
  return businessRecords(value).at(-1) || {}
}

function businessCode(result) {
  const codes = businessRecords(responseValue(result)).map((item) => item.resultCode ?? item.code).filter((value) => value !== undefined && value !== null && String(value) !== '')
  return cleanText(codes.at(-1) ?? (result?.ok ? 'HTTP_2XX' : `HTTP_${result?.status || 0}`), 80)
}

function publicStep(result) {
  const envelope = nestedBusinessData(responseValue(result))
  const data = object(envelope.data) || envelope
  return {
    transportOk: Boolean(result?.ok),
    status: Number(result?.status || 0),
    code: businessCode(result),
    message: cleanText(envelope.resultDesc ?? envelope.message ?? data.message ?? result?.message),
    response: responseValue(result),
  }
}

function itemCode(value) {
  const normalized = cleanText(value, 80)
  return /^[A-Za-z0-9._:-]{1,80}$/.test(normalized) ? normalized : ''
}

async function runPortal(session, path, body, run = executePortalActivityStep, options = {}) {
  return run(session, {
    method: 'POST',
    path,
    body,
    ...(options.query ? { query: options.query } : {}),
    refererPath: options.refererPath || REFERER_PATH,
  })
}

function smsRequired(result) {
  return businessRecords(responseValue(result)).some((item) => ['smsverification', 'need_sms_check', 'kdtgsmsverification'].includes(cleanText(item.code, 80).toLowerCase())
    || Boolean(item.smsType || item.smsVerification))
}

function smsResultSuccess(result) {
  const records = businessRecords(responseValue(result))
  if (!result.ok || records.some((item) => item.success === false || String(item.resultMsg).toLowerCase() === 'false'
    || [item.code, item.resultCode].some((value) => value !== undefined && value !== null && String(value) !== '' && !['success', 'bizSuccess', '00', '00000', '0'].includes(String(value))))) return false
  const resultMsg = nestedBusinessData(responseValue(result)).resultMsg
  return String(resultMsg).toLowerCase() === 'true' || ['success', 'bizSuccess', '00', '00000', '0'].includes(businessCode(result))
}

export async function initializePremiumBroadband(session, run = executePortalActivityStep) {
  const indexQQTZX = publicStep(await runPortal(session, `${API_BASE}/indexQQTZX`, {}, run))
  const index = publicStep(await runPortal(session, `${API_BASE}/index`, {}, run))
  return {
    ok: true,
    data: {
      ...indexQQTZX,
      response: { indexQQTZX: indexQQTZX.response, index: index.response },
      indexQQTZX,
      index,
    },
  }
}

export async function checkPremiumBroadband(session, input = {}, run = executePortalActivityStep) {
  const normalizedItemCode = itemCode(input.itemCode)
  if (!normalizedItemCode) return failure('产品 itemCode 格式不正确', 'PREMIUM_BROADBAND_ITEM_CODE_INVALID')
  const result = await runPortal(
    session,
    `${API_BASE}/checkMobile`,
    { itemCode: normalizedItemCode },
    run,
    { query: { itemCode: normalizedItemCode } },
  )
  return { ok: true, data: publicStep(result) }
}

export async function submitPremiumBroadband(session, input = {}, run = executePortalActivityStep) {
  const normalizedItemCode = itemCode(input.itemCode)
  if (!normalizedItemCode) return failure('产品 itemCode 格式不正确', 'PREMIUM_BROADBAND_ITEM_CODE_INVALID')

  const ownerName = cleanText(input.ownerName, 50)
  const identityNumber = cleanText(input.identityNumber, 20).toUpperCase()
  const address = cleanText(input.address, 320)
  const contactPhone = cleanText(input.contactPhone, 20)
  const installDate = cleanText(input.installDate, 8)
  const timeSlot = cleanText(input.timeSlot, 2)
  if (!address || !/^1\d{10}$/.test(contactPhone) || !/^\d{8}$/.test(installDate) || !['1', '2', '3', '4'].includes(timeSlot)) {
    return failure('尊享宽带提交参数不完整', 'PREMIUM_BROADBAND_INPUT_INVALID')
  }

  const precheckResult = await runPortal(
    session,
    `${API_BASE}/checkMobile`,
    { itemCode: normalizedItemCode },
    run,
    { query: { itemCode: normalizedItemCode } },
  )
  const precheck = publicStep(precheckResult)
  const precheckEnvelope = nestedBusinessData(responseValue(precheckResult))
  const precheckData = object(precheckEnvelope.data) || precheckEnvelope

  let realName
  if (cleanText(precheckData.isRealName).toUpperCase() !== 'Y' && ownerName && identityNumber) {
    realName = publicStep(await runPortal(
      session,
      `${API_BASE}/checkRealName`,
      { ID: identityNumber, NAME: ownerName },
      run,
    ))
  }

  const commitResult = await runPortal(session, `${API_BASE}/commitQQTZX`, {
    item_code: normalizedItemCode,
    address,
    lx_phoneNo: contactPhone,
    lx_name: ownerName,
    pre_date: installDate,
    pre_date_quantum: timeSlot,
  }, run)
  const commit = publicStep(commitResult)

  let sms
  if (commit.transportOk && smsRequired(commitResult)) {
    const smsIndexResult = await runPortal(session, `${SMS_API_BASE}/index`, {}, run, { refererPath: SMS_REFERER_PATH })
    sms = {
      required: true,
      index: publicStep(smsIndexResult),
    }
  }

  let resultQuery
  if (commit.transportOk && !sms && smsResultSuccess(commitResult)) {
    resultQuery = publicStep(await runPortal(session, RESULT_PATH, {}, run))
  }

  return {
    ok: true,
    data: {
      precheck,
      ...(realName ? { realName } : {}),
      commit,
      ...(sms ? { smsRequired: true, sms } : {}),
      ...(resultQuery ? { resultQuery } : {}),
    },
  }
}

export async function initializePremiumBroadbandSms(session, run = executePortalActivityStep) {
  const result = await runPortal(session, `${SMS_API_BASE}/index`, {}, run, { refererPath: SMS_REFERER_PATH })
  return { ok: true, data: publicStep(result) }
}

export async function sendPremiumBroadbandSms(session, run = executePortalActivityStep) {
  const result = await runPortal(session, `${SMS_API_BASE}/sendCode`, {}, run, { refererPath: SMS_REFERER_PATH })
  return { ok: true, data: publicStep(result) }
}

export async function verifyPremiumBroadbandSms(session, input = {}, run = executePortalActivityStep) {
  const yzm = cleanText(input.yzm, 12)
  if (!/^\d{4,8}$/.test(yzm)) return failure('请输入短信验证码', 'PREMIUM_BROADBAND_SMS_CODE_INVALID')
  const checkResult = await runPortal(session, `${SMS_API_BASE}/checkCode`, { yzm }, run, { refererPath: SMS_REFERER_PATH })
  const check = publicStep(checkResult)
  let resultQuery
  if (smsResultSuccess(checkResult)) {
    resultQuery = publicStep(await runPortal(session, RESULT_PATH, {}, run))
  }
  return {
    ok: true,
    data: {
      check,
      success: smsResultSuccess(checkResult),
      ...(resultQuery ? { resultQuery } : {}),
    },
  }
}

export const premiumBroadbandInternals = {
  businessCode,
  nestedBusinessData,
  publicStep,
  smsRequired,
  smsResultSuccess,
}
