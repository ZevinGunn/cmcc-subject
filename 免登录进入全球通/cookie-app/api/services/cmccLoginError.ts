export function describeCmccLoginError(error: unknown): {
  httpStatus: number
  errorCode: string
  message: string
} {
  const err = error as NodeJS.ErrnoException | undefined
  const code = err?.code || ''
  const message = error instanceof Error ? error.message : ''
  if (message === 'UPSTREAM_TIMEOUT' || ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code)) {
    return { httpStatus: 504, errorCode: 'UPSTREAM_TIMEOUT', message: '连接10086登录接口超时，请稍后重试' }
  }
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return { httpStatus: 502, errorCode: 'UPSTREAM_DNS_ERROR', message: '10086登录接口域名解析失败，请稍后重试' }
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) {
    return { httpStatus: 502, errorCode: 'UPSTREAM_CONNECTION_FAILED', message: '连接10086登录接口失败，请稍后重试' }
  }
  if (/SSL|TLS|CERT|UNABLE_TO_VERIFY/.test(code)) {
    return { httpStatus: 502, errorCode: 'UPSTREAM_TLS_ERROR', message: '10086登录接口安全连接失败，请稍后重试' }
  }
  const pageStatus = message.match(/^Failed to fetch login HTML: (\d{3})$/)?.[1]
  if (pageStatus) {
    return { httpStatus: 502, errorCode: `LOGIN_PAGE_HTTP_${pageStatus}`, message: `获取10086登录页面失败（HTTP ${pageStatus}），请稍后重试` }
  }
  if (message === 'Failed to extract csrf/reqTmp from login HTML') {
    return { httpStatus: 502, errorCode: 'LOGIN_PAGE_INVALID', message: '10086登录页面未返回必要的登录参数，请稍后重试' }
  }
  if (/^Failed to (fetch|parse) risk token/.test(message)) {
    return { httpStatus: 502, errorCode: 'LOGIN_RISK_TOKEN_FAILED', message: '获取10086登录安全凭据失败，请稍后重试' }
  }
  if (code === 'ENOENT' || message.includes('did not expose aesEncrypt/aesDecrypt')) {
    return { httpStatus: 500, errorCode: 'LOGIN_CRYPTO_UNAVAILABLE', message: '10086登录加密组件未就绪，请联系管理员' }
  }
  return { httpStatus: 500, errorCode: 'UPSTREAM_ERROR', message: '10086登录请求处理失败，请稍后重试' }
}
