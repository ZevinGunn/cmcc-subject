export type ActivityService = 'workspace' | 'modules' | 'activities' | 'app'

export type ActivityConnection = {
  service: ActivityService
  device: string
  localAddress: string
  localPort: number
  remoteAddress: string
  connectedAt: string
}

export type ActivityEgress = {
  device: string | null
  localAddress: string | null
  publicAddress: string | null
  checkedAt: string
  connections: ActivityConnection[]
}

export function canInspectActivityEgress(admin: { id?: string; role?: string } | null | undefined) {
  return admin?.role === 'super_admin' && typeof admin.id === 'string' && !!admin.id && !admin.id.startsWith('portal:')
}
