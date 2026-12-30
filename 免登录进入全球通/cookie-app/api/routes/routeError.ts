import type { Response } from 'express'

// 统一 HTTP 错误格式。业务错误映射及是否允许返回上游明细由各路由决定。
export function fail(
  res: Response,
  status: number,
  message: string,
  requestId: string,
  errorCode: string,
  response?: unknown,
): void {
  res.status(status).json({
    ok: false, message, errorCode, requestId,
    ...(response !== undefined ? { response } : {}),
  })
}
