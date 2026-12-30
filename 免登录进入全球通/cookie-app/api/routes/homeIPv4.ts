import express from 'express'
import { publicIPv4 } from '../services/publicIPv4.js'

const host = 'home.1008086.xyz'
const mime = 'application/dns-message'
const wireName = Buffer.from('\x04home\x071008086\x03xyz\x00', 'latin1')
const typeAt = 12 + wireName.length
const end = typeAt + 4
// 只查本站公开的 A 记录。上游 URL 固定，不转发设备发来的域名、报文或请求头。
function addressCache(request: typeof fetch) {
  let cache: { ips: string[], until: number } | undefined
  let pending: Promise<string[]> | undefined
  let retryAt = 0
  async function refresh() {
    const response = await request(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, {
      headers: { accept: 'application/dns-json' }, redirect: 'error', signal: AbortSignal.timeout(3500),
    })
    if (!response.ok) throw new Error('解析服务不可用')
    const payload = await response.json()
    if (payload.Status !== 0 || !Array.isArray(payload.Answer)) throw new Error('解析失败')
    const records = payload.Answer.filter((a: { name: string, type: number, data: string, TTL: number }) =>
      a.type === 1 && (a.name === host || a.name === host + '.') && publicIPv4(a.data) &&
      Number.isInteger(a.TTL) && a.TTL >= 0)
    const ips = [...new Set<string>(records.map(a => a.data))].slice(0, 8)
    if (!ips.length) throw new Error('无可用地址')
    const ttl = Math.max(5, Math.min(300, ...records.map(a => a.TTL)))
    cache = { ips, until: Date.now() + ttl * 1000 }
    return ips
  }
  return async () => {
    if (cache && cache.until > Date.now()) return cache.ips
    if (pending) return pending
    if (Date.now() < retryAt) throw new Error('解析冷却中')
    pending = refresh().catch(error => { retryAt = Date.now() + 10000; throw error })
      .finally(() => { pending = undefined })
    return pending
  }
}

// 接受一个未压缩的 IN 问题和可选的 EDNS(0) OPT。其他名称、操作和额外记录一律拒绝。
function questionType(q: Buffer) {
  if (q.length < end || q.length > 1232 || (q.readUInt16BE(2) & ~0x0130) ||
      q.readUInt16BE(4) !== 1 || q.readUInt32BE(6) || q.readUInt16BE(typeAt + 2) !== 1 ||
      q.toString('latin1', 12, typeAt).toLowerCase() !== wireName.toString('latin1')) return 0
  const additional = q.readUInt16BE(10)
  if (additional === 0) {
    if (q.length !== end) return 0
  } else if (additional !== 1 || q.length < end + 11 || q[end] || q.readUInt16BE(end + 1) !== 41 ||
             q[end + 6] || q.readUInt16BE(end + 9) !== q.length - end - 11) return 0
  const type = q.readUInt16BE(typeAt)
  return [1, 28, 64, 65].includes(type) ? type : 0
}

function answer(q: Buffer, ips: string[]) {
  // AAAA / SVCB / HTTPS 返回 NOERROR 空应答，防止浏览器继续使用 ipv6hint。
  const edns = q.readUInt16BE(10) === 1
  const reply = Buffer.alloc(end + ips.length * 16 + (edns ? 11 : 0))
  q.copy(reply, 0, 0, end)
  reply.writeUInt16BE(0x8080 | (q.readUInt16BE(2) & 0x0100), 2)
  reply.writeUInt16BE(ips.length, 6)
  // 对 EDNS(0) 返回空 OPT，不回显设备信息、填充内容或其他选项。
  if (edns) reply.write('00002904d0000000000000', reply.length - 11, 'hex')
  for (const [i, ip] of ips.entries()) {
    const offset = end + i * 16
    // NAME 指向问题中的同一域名，TYPE=A，CLASS=IN，TTL=30 秒，长度 4。
    reply.write('c00c000100010000001e0004', offset, 'hex')
    reply.set(ip.split('.').map(Number), offset + 12)
  }
  return reply
}

function profile(ips: string[]) {
  // 域名及身份固定，仅插入经过 publicIPv4 校验的引导地址。证书仍按原域名验证。
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>xyz.1008086.home.cellular</string>
  <key>PayloadUUID</key><string>51A7B062-F6DC-4880-9888-19B3B4711350</string>
  <key>PayloadDisplayName</key><string>移动能力面板 · 蜂窝网络 IPv4</string>
  <key>PayloadDescription</key><string>仅在蜂窝网络上为 ${host} 匹配专用解析。不会安装证书或 VPN。移除此描述文件即可恢复系统解析。</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadContent</key><array><dict>
    <key>PayloadType</key><string>com.apple.dnsSettings.managed</string>
    <key>PayloadVersion</key><integer>1</integer>
    <key>PayloadIdentifier</key><string>xyz.1008086.home.cellular.dns</string>
    <key>PayloadUUID</key><string>B8FB5A72-E764-4E50-8CC8-DFB311B89E65</string>
    <key>PayloadDisplayName</key><string>${host} 蜂窝网络解析</string>
    <key>DNSSettings</key><dict>
      <key>DNSProtocol</key><string>HTTPS</string>
      <key>ServerURL</key><string>https://${host}/api/network/home-ipv4/dns-query</string>
      <key>ServerAddresses</key><array>${ips.map(ip => `<string>${ip}</string>`).join('')}</array>
      <key>SupplementalMatchDomains</key><array><string>${host}</string></array>
      <key>AllowFailover</key><true/>
    </dict>
    <key>OnDemandRules</key><array>
      <dict><key>InterfaceTypeMatch</key><string>Cellular</string><key>Action</key><string>Connect</string></dict>
      <dict><key>Action</key><string>Disconnect</string></dict>
    </array>
  </dict></array>
</dict></plist>`
}

export function homeIPv4Router(request: typeof fetch = fetch) {
  const router = express.Router()
  const addresses = addressCache(request)
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff')
    if (req.hostname !== host) return res.status(404).end()
    next()
  })
  router.get('/home.mobileconfig', async (_req, res) => {
    try {
      const body = Buffer.from(profile(await addresses()))
      res.attachment('home.mobileconfig').type('application/x-apple-aspen-config').send(body)
    } catch { res.status(503).end() }
  })
  router.all('/dns-query', express.raw({ type: mime, limit: 1232, inflate: false }), async (req, res) => {
    let q: Buffer
    if (req.method === 'POST') {
      if (!req.is(mime)) return res.status(415).end()
      q = req.body
    } else if (req.method === 'GET') {
      const dns = req.query.dns
      if (typeof dns !== 'string' || !/^[A-Za-z0-9_-]{1,1643}$/.test(dns)) return res.status(400).end()
      q = Buffer.from(dns, 'base64url')
    } else return res.set('Allow', 'GET, POST').status(405).end()
    const type = Buffer.isBuffer(q) && questionType(q)
    if (!type) return res.status(400).end()
    try {
      res.type(mime).send(answer(q, type === 1 ? await addresses() : []))
    } catch { res.status(503).end() }
  })
  router.use((err: { status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err)
    res.status(err.status === 413 || err.status === 415 ? err.status : 400).end()
  })
  router.use((_req, res) => { res.status(404).end() })
  return router
}
