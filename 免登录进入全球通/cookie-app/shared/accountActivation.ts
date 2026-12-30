export type ActivationSummary = {
  status?: number | string
  message?: string
  resultStatusCode?: number | string
  resultStatusDesc?: string
  dataResultCode?: string
  dataResultDesc?: string
  tariffPackages?: string
  customerAssignment?: string
  brandLevelName?: string
  telNumStar?: string
  oprTime?: string
  id?: string
}

export function parseActivationPayload(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined
    }
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

// 页面摘要保留旧版的空数组投影。持久化只接受对象，使用上面的 parseActivationPayload。
export function parseActivationSummary(
  rawText: string,
): ActivationSummary | undefined {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return undefined
    const resultStatus = (parsed.resultStatus ?? {}) as Record<string, unknown>
    const data = (parsed.data ?? {}) as Record<string, unknown>
    const resultData = (data.resultData ?? {}) as Record<string, unknown>
    return {
      status: parsed.status as number | string | undefined,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
      resultStatusCode: resultStatus.resultCode as number | string | undefined,
      resultStatusDesc:
        typeof resultStatus.resultDesc === 'string'
          ? resultStatus.resultDesc
          : undefined,
      dataResultCode:
        typeof data.resultCode === 'string' ? data.resultCode : undefined,
      dataResultDesc:
        typeof data.resultDesc === 'string' ? data.resultDesc : undefined,
      tariffPackages:
        typeof resultData.tariffPackages === 'string'
          ? resultData.tariffPackages
          : undefined,
      customerAssignment:
        typeof resultData.customerAssignment === 'string'
          ? resultData.customerAssignment
          : undefined,
      brandLevelName:
        typeof resultData.brandLevelName === 'string'
          ? resultData.brandLevelName
          : undefined,
      telNumStar:
        typeof resultData.telNumStar === 'string'
          ? resultData.telNumStar
          : undefined,
      oprTime: typeof data.oprTime === 'string' ? data.oprTime : undefined,
      id: typeof parsed.id === 'string' ? parsed.id : undefined,
    }
  } catch {
    return undefined
  }
}

// 缺少结果码时保留未知状态。只有显式失败才允许调用方标记失效。
export function computeCookieValid(summary?: {
  status?: unknown
  resultStatusCode?: unknown
  dataResultCode?: unknown
}): boolean | null {
  if (!summary) return null
  const statusOk = summary.status === 0 || summary.status === '0'
  const resultOk =
    summary.resultStatusCode === 0 || summary.resultStatusCode === '0'
  const dataOk = summary.dataResultCode === '0000'
  if (statusOk || resultOk || dataOk) return true
  const statusKnown =
    summary.status !== undefined ||
    summary.resultStatusCode !== undefined ||
    summary.dataResultCode !== undefined
  return statusKnown ? false : null
}

// 服务端根据原始结果码判断。页面摘要仅展示字符串型 data.resultCode。
export function computeActivationCookieValidity(
  payload?: Record<string, unknown>,
): boolean | null {
  if (!payload) return null
  const status = payload.status
  const resultStatus =
    payload.resultStatus && typeof payload.resultStatus === 'object'
      ? (payload.resultStatus as Record<string, unknown>).resultCode
      : undefined
  const dataResult =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>).resultCode
      : undefined
  return computeCookieValid({ status, resultStatusCode: resultStatus, dataResultCode: dataResult })
}
