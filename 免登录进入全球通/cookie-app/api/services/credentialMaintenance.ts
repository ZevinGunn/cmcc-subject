import { summary, type Checks, type Outcome } from '../../shared/maintenance.js'

export type CredentialMaintenanceResult = { status: Outcome; message: string }

export function permissionDenied(message?: string, status?: number) {
  return status === 403 || /暂无权限|无权访问|渠道受限|权限不足|权限受限|\b(?:05050006|05010048|180000|403)\b/.test(message ?? '')
}

export function safeFailure(message = '') {
  if (message.includes('首页跳转')) return '首页跳转（登录未确认）'
  if (message.includes('首页解析失败')) return '首页解析失败'
  if (permissionDenied(message)) {
    const code = message.match(/\b(?:05050006|05010048|180000|403)\b/)?.[0]
    return '权限受限' + (code ? '（' + code + '）' : '') + '，已停止重试'
  }
  if (/未确认登录/.test(message)) return '登录未确认'
  if (/过期|失效|未登录/.test(message)) return '登录校验未通过'
  if (/超时|网络/.test(message)) return '网络异常'
  if (/302|csrf-token/.test(message)) return '首页未确认登录'
  return '检查失败'
}

export async function maintainCredentialChannels(args: {
  hasYunpan: boolean
  maintainYunpan: () => Promise<CredentialMaintenanceResult & { verified?: boolean }>
  maintain10086: (checks: Checks) => Promise<CredentialMaintenanceResult>
}): Promise<CredentialMaintenanceResult> {
  const checks: Checks = {}
  const notes: string[] = []
  const failed = (error: unknown): CredentialMaintenanceResult => ({
    status: 'failed', message: error instanceof Error ? error.message : '',
  })
  if (args.hasYunpan) {
    const cloud = await args.maintainYunpan().catch(failed)
    checks.cloud = ('verified' in cloud && cloud.verified) ? 'success' : cloud.status
    if (checks.cloud === 'success') checks.member = cloud.status
    if (cloud.status === 'failed') {
      notes.push((checks.cloud === 'success' ? '全球通' : '云盘') + '：' + safeFailure(cloud.message))
      if (permissionDenied(cloud.message)) return report(checks, notes)
    }
  }
  const secondary = await args.maintain10086(checks).catch(failed)
  checks.home ??= secondary.status
  if (secondary.status === 'failed') {
    const channel = checks.star === 'failed' ? '星动日' : checks.home === 'failed' ? '10086 首页' : '10086 资料'
    notes.push(channel + '：' + safeFailure(secondary.message))
  }
  return report(checks, notes, secondary.status === 'failed')
}

function report(checks: Checks, notes: string[], failed = false): CredentialMaintenanceResult {
  const outcomes = Object.values(checks)
  const status = failed || outcomes.includes('failed') ? 'failed' : outcomes.includes('success') ? 'success' : 'skipped'
  return { status, message: [summary(checks), ...notes].join('\n') }
}
