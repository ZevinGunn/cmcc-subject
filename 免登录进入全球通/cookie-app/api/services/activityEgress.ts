import { readFile } from 'node:fs/promises'
import https from 'node:https'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import type { ActivityConnection, ActivityEgress, ActivityService } from '../../shared/activityEgress.js'
import { publicIPv4 } from './publicIPv4.js'
import { egressProbeHosts, lastDirectConnection, physicalRoute, serverDirectEnabled } from './directNetwork.js'

type Source = Pick<ActivityEgress, 'device' | 'localAddress'>
type Probe = (local: string) => Promise<string | null>
const services: ActivityService[] = ['workspace', 'modules', 'activities', 'app']

// 公网地址只来自固定的 HTTPS 回显，不采用浏览器、转发头或活动响应中的地址。
function echo(hostname: string, local: string): Promise<string | null> {
  return new Promise(resolve => {
    const req = https.get({ hostname, path: '/', signal: AbortSignal.timeout(3000),
      headers: { Accept: 'text/plain', Connection: 'close' } }, res => {
      if (res.statusCode !== 200 || res.socket.localAddress !== local) {
        res.destroy()
        return resolve(null)
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        text += chunk
        if (text.length > 64) { res.destroy(); resolve(null) }
      })
      res.on('aborted', () => resolve(null))
      res.on('error', () => resolve(null))
      res.on('end', () => resolve(publicIPv4(text.trim()) ? text.trim() : null))
    })
    req.on('error', () => resolve(null))
  })
}

async function probe(local: string) {
  if (process.platform !== 'darwin' || !serverDirectEnabled()) return null
  for (const host of egressProbeHosts) {
    const address = await echo(host, local)
    if (address) return address
  }
  return null
}

function sample(service: ActivityService, record: Partial<ActivityConnection>): ActivityConnection | null {
  const { device, localAddress, localPort, remoteAddress, connectedAt } = record
  if (typeof device !== 'string' || !/^en\d+$/.test(device) || !localAddress || !isIPv4(localAddress)
    || !remoteAddress || !isIPv4(remoteAddress) || !localPort || !Number.isInteger(localPort)
    || localPort < 1 || localPort > 65535 || typeof connectedAt !== 'string' || !Number.isFinite(Date.parse(connectedAt))) return null
  return { service, device, localAddress, localPort, remoteAddress, connectedAt: new Date(connectedAt).toISOString() }
}

async function latest(service: ActivityService, directory: string) {
  let connection: ActivityConnection | null = null
  try {
    const text = await readFile(path.join(directory, service + '.json'), 'utf8')
    connection = sample(service, JSON.parse(text))
  } catch { /* 首次活动前或后台尚未写入，保留空状态。 */ }
  if (service === 'app') {
    const node = lastDirectConnection()
    if (node && (!connection || Date.parse(node.connectedAt) > Date.parse(connection.connectedAt))) return sample(service, node)
  }
  return connection
}

// 同一时刻只做一次探测。只缓存公网样本，业务源端口每次都读取。
export function createActivityEgress(
  route: () => Promise<Source> = physicalRoute, measure: Probe = probe,
  directory = path.resolve('.workspace/activity-egress'), now = Date.now,
) {
  type Measurement = Omit<ActivityEgress, 'connections'>
  let cache: { expires: number; pending: Promise<Measurement> } | undefined
  async function read(): Promise<Measurement> {
    const checkedAt = new Date(now()).toISOString()
    const { device, localAddress } = await route().catch(() => ({ device: null, localAddress: null }))
    const publicAddress = device && localAddress ? await measure(localAddress).catch(() => null) : null
    return { device, localAddress, publicAddress, checkedAt }
  }
  return async (): Promise<ActivityEgress> => {
    if (!cache || now() >= cache.expires) cache = { expires: now() + 30_000, pending: read() }
    const snapshot = await cache.pending
    const rows = await Promise.all(services.map(service => latest(service, directory)))
    return { ...snapshot, connections: rows.filter((row): row is ActivityConnection => !!row) }
  }
}

export const activityEgress = createActivityEgress()
