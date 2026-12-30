export function homeFailure(status: number) {
  if (status === 403) return { errorCode: 'HOME_FORBIDDEN', message: '10086 首页权限受限（HTTP 403）' }
  if (status === 401) return { errorCode: 'HOME_UNAUTHORIZED', message: '10086 首页要求重新登录（HTTP 401）' }
  if (status >= 300 && status < 400) {
    return { errorCode: 'HOME_REDIRECT', message: `10086 首页跳转（HTTP ${status}），未通过登录校验` }
  }
  if (status === 200) return { errorCode: 'HOME_PARSE_FAILED', message: '10086 首页解析失败（HTTP 200），未通过登录校验' }
  return { errorCode: 'HOME_HTTP_ERROR', message: `10086 首页请求失败（HTTP ${status}）` }
}

export function shouldPersistInvalidFromActivateFailure(args: {status?: string | number; message?: string}) {
  return Number(args.status) === 401
}
