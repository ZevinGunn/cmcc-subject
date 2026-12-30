export type JsonRecord = Record<string, unknown>

export class AigouOrderError extends Error {
  readonly code: string
  readonly status: number
  readonly response?: unknown

  constructor(message: string, code = 'AIGOU_ORDER_ERROR', status = 424, response?: unknown) {
    super(message)
    this.name = 'AigouOrderError'
    this.code = code
    this.status = status
    this.response = response
  }
}

export function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined
}

export function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim()
}

export function resultCode(payload?: JsonRecord): string {
  return text(payload?.resultCode ?? payload?.code)
}

export function resultMessage(payload: JsonRecord | undefined, fallback: string): string {
  return text(payload?.msg ?? payload?.message ?? payload?.resultMsg) || fallback
}

export function tryParseJson(textValue: string): JsonRecord | undefined {
  try {
    return asRecord(JSON.parse(textValue) as unknown)
  } catch {
    return undefined
  }
}

export function parseJson(value: string): JsonRecord {
  const record = tryParseJson(value)
  if (record) return record
  throw new AigouOrderError('爱购商城返回了无法解析的响应', 'INVALID_UPSTREAM_RESPONSE', 502)
}
