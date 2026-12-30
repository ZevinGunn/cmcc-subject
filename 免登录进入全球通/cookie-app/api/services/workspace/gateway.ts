import fs from 'node:fs'
import path from 'node:path'

type WorkspaceConfig = { enabled: boolean; port: number; serviceKey: string }
export class WorkspaceError extends Error {
  constructor(message: string, readonly code = 'WORKSPACE_UNAVAILABLE', readonly status = 503) { super(message) }
}

export interface WorkspaceGateway {
  enabled(): boolean
  json<T = any>(owner: string, method: string, route: string, body?: unknown): Promise<T>
  stream(owner: string, route: string, body: unknown, signal: AbortSignal): Promise<Response>
}

function config(): WorkspaceConfig | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.resolve('.workspace/config.json'), 'utf8'))
    if (typeof value.enabled !== 'boolean' || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 || typeof value.serviceKey !== 'string' || value.serviceKey.length < 32) return null
    return value
  } catch { return null }
}

async function upstreamError(response: Response): Promise<never> {
  let value: any
  try { value = await response.json() } catch { /* 不透传网关 HTML 或异常正文 */ }
  const code = /^[A-Za-z0-9_-]{1,64}$/.test(value?.errorCode || '') ? value.errorCode : 'WORKSPACE_UNAVAILABLE'
  throw new WorkspaceError(typeof value?.message === 'string' && value.message.length <= 300 ? value.message : '工作台服务暂不可用，请稍后重试', code, [400, 401, 403, 404, 409, 413, 422, 429, 502, 503, 504].includes(response.status) ? response.status : 502)
}

export class LocalWorkspaceGateway implements WorkspaceGateway {
  enabled() { return config()?.enabled === true }

  private async request(owner: string, method: string, route: string, body?: unknown, signal?: AbortSignal) {
    const settings = config()
    if (!settings?.enabled) throw new WorkspaceError('移动工作台当前未启用', 'WORKSPACE_DISABLED')
    if (!/^\/(?:v1|internal)\/[a-zA-Z0-9/_-]+$/.test(route)) throw new WorkspaceError('工作台请求路径无效', 'INVALID_PATH', 400)
    const verifyCapture = route.endsWith('/refresh') && typeof body === 'object' && body !== null &&
      'verifyMobileSession' in body && body.verifyMobileSession === true
    try {
      return await fetch(`http://127.0.0.1:${settings.port}${route}`, {
        method, redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Service': settings.serviceKey, 'X-Workspace-Owner': owner },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal || AbortSignal.timeout(route.startsWith('/internal/') ? 10000 : route === '/v1/credential-health/run' ? 600000 : route.endsWith('/import-har') || verifyCapture ? 180000 : /\/(run|prepare)$/.test(route) ? 150000 : 60000),
      })
    } catch {
      throw new WorkspaceError('移动工作台连接超时或不可用，请稍后重试', 'WORKSPACE_UNAVAILABLE')
    }
  }

  async json<T = any>(owner: string, method: string, route: string, body?: unknown): Promise<T> {
    const response = await this.request(owner, method, route, body)
    if (!response.ok) return upstreamError(response)
    let value: any
    try { value = await response.json() } catch { throw new WorkspaceError('工作台响应格式异常') }
    if (value?.ok !== true || !value.data) throw new WorkspaceError('工作台响应格式异常')
    return value.data as T
  }

  async stream(owner: string, route: string, body: unknown, signal: AbortSignal) {
    const response = await this.request(owner, 'POST', route, body, signal)
    if (!response.ok) return upstreamError(response)
    if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) throw new WorkspaceError('工作台没有返回流式响应')
    return response
  }
}

export const workspaceGateway = new LocalWorkspaceGateway()
