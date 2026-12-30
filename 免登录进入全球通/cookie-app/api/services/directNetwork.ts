import { execFile } from 'node:child_process'
import { Resolver } from 'node:dns/promises'
import { closeSync } from 'node:fs'
import { createRequire } from 'node:module'
import http from 'node:http'
import https from 'node:https'
import { isIPv4, isIPv6, Socket } from 'node:net'
import { promisify } from 'node:util'
import { Agent, buildConnector, setGlobalDispatcher } from 'undici'
import type { ActivityConnection } from '../../shared/activityEgress.js'

// 固定外部探测目标，探测本身不能覆盖活动连接记录。
export const egressProbeHosts: readonly string[] = ['ip.3322.net', 'checkip.amazonaws.com']
const run = promisify(execFile)
const readSetting = async (file: string, args: string[]) =>
  (await run(file, args, { timeout: 1200, maxBuffer: 8192 })).stdout.trim()
const blocked = () => Object.assign(new Error('无法确认本机直连，已停止外部连接'), { code: 'DIRECT_NETWORK_UNAVAILABLE' })
const fake = (address: string) => /^198\.(18|19)\./.test(address)
const usableIPv4 = (ip: string) => isIPv4(ip) && !fake(ip) && !/^(0|127)\./.test(ip)
const local = (host: string) => host === 'localhost' || host === '::1' ||
  (isIPv4(host) && /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host))

export async function physicalRoute(read = readSetting) {
  try {
    const route = await read('/sbin/route', ['-n', 'get', 'default'])
    const device = route.match(/^\s*interface:\s*(en\d+)\s*$/m)?.[1]
    if (!device) throw blocked()
    const [localAddress, raw] = await Promise.all([
      read('/usr/sbin/ipconfig', ['getifaddr', device]),
      read('/usr/sbin/ipconfig', ['getoption', device, 'domain_name_server']),
    ])
    const servers = raw.split(/[\s,]+/).filter(usableIPv4)
    if (!usableIPv4(localAddress) || !servers.length) throw blocked()
    const resolver = new Resolver({ timeout: 1500, tries: 2 })
    resolver.setServers(servers)
    resolver.setLocalAddress(localAddress)
    return { device, localAddress, resolve: (host: string) => resolver.resolve4(host) }
  } catch {
    // 系统命令失败可能携带网卡信息。仅向调用方暴露固定错误。
    throw blocked()
  }
}

type Route = Awaited<ReturnType<typeof physicalRoute>>
type Endpoint = { address: string; localAddress: string; device: string }

// 短时复用同一物理网卡的路由与解析结果，切换网络后整组过期，失败不沿用旧地址。
export function createDirectResolver(discover: () => Promise<Route> = physicalRoute, now = Date.now) {
  let route: Promise<Route> | undefined
  let expires = 0
  const answers = new Map<string, Promise<Endpoint>>()
  return async (hostname: string): Promise<Endpoint | undefined> => {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (local(host)) return undefined
    if (fake(host) || isIPv6(host) || !host) throw blocked()
    const time = now()
    if (!route || time >= expires) {
      answers.clear()
      expires = time + 30_000
      route = discover()
      const current = route
      current.catch(() => { if (route === current) expires = 0 })
    }
    let pending = answers.get(host)
    if (!pending) {
      pending = route.then(async ({ device, localAddress, resolve }) => {
        const ips = isIPv4(host) ? [host] : await resolve(host)
        const address = ips.find(usableIPv4)
        if (!address) throw blocked()
        return { device, address, localAddress }
      })
      answers.set(host, pending)
      pending.catch(() => { if (answers.get(host) === pending) answers.delete(host) })
    }
    return pending
  }
}

type Resolve = ReturnType<typeof createDirectResolver>
let installed = false
let resolveDirect: Resolve | undefined
const bound = new WeakSet<http.Agent>()

export function serverDirectEnabled() {
  return installed
}

const require = createRequire(import.meta.url)
type Connection = Omit<ActivityConnection, 'service'>
let lastConnection: Connection | undefined

export function lastDirectConnection(): Connection | undefined {
  return lastConnection && { ...lastConnection }
}

function openSocket({ device, localAddress, address }: Endpoint) {
  // 非 macOS 下仅本地模拟测试注入解析器，生产仅在 macOS 启用此入口。
  if (process.platform !== 'darwin') return new Socket()
  const loopback = device === 'lo0' && localAddress === '127.0.0.1' && address === localAddress
  if (!loopback && (!/^en\d+$/.test(device) || !usableIPv4(localAddress) || !usableIPv4(address))) throw blocked()
  let fd: number | undefined
  try {
    const bind: (name: string, local: string) => number = require('../../.workspace/direct-interface.node')
    fd = bind(device, localAddress)
    if (!Number.isSafeInteger(fd) || fd < 0) throw blocked()
    // libuv 接管 fd；TCP 建立之前不能在未连接的描述符上启动读取。
    const options = { fd, manualStart: true }
    return new Socket(options)
  } catch {
    if (Number.isSafeInteger(fd) && fd >= 0) closeSync(fd)
    throw blocked()
  }
}

async function dial(resolve: Resolve, host: string, port: number, timeout = 10000): Promise<Socket> {
  const endpoint = await resolve(host)
  if (!endpoint) throw blocked()
  const { device, address, localAddress } = endpoint
  const socket = openSocket(endpoint)
  return new Promise((accept, reject) => {
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error('本机直连超时'), { code: 'ETIMEDOUT' })),
      timeout > 0 ? timeout : 10000)
    const fail = (error: Error) => {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }
    socket.once('error', fail)
    socket.once('connect', () => {
      if (socket.localAddress !== localAddress || !socket.localPort || socket.remoteAddress !== address) return fail(blocked())
      clearTimeout(timer)
      socket.off('error', fail)
      if (!egressProbeHosts.includes(host.toLowerCase().replace(/\.$/, ''))) {
        lastConnection = { device, localAddress: socket.localAddress, localPort: socket.localPort,
          remoteAddress: socket.remoteAddress, connectedAt: new Date().toISOString() }
      }
      accept(socket)
    })
    try {
      // Darwin 原生组件已绑定网卡及源地址，不能再次 bind。
      socket.connect({ host: address, family: 4, port, ...(process.platform === 'darwin' ? {} : { localAddress }) })
    } catch (error) { fail(error as Error) }
  })
}

// 只接管本服务持有的 Agent。复用原有 HTTPS Agent 的 SNI、会话缓存和业务 TLS 选项。
export function serverDirectAgent<T extends http.Agent>(agent: T): T {
  const resolve = resolveDirect
  if (!resolve || bound.has(agent)) return agent
  const create = agent.createConnection.bind(agent)
  agent.createConnection = (options, callback) => {
    const host = options.hostname || options.host || ''
    if (options.socketPath || local(host)) return create(options, callback)
    const secure = agent instanceof https.Agent
    void dial(resolve, host, Number(options.port || (secure ? 443 : 80)), options.timeout).then(socket => {
      try {
        const stream = secure ? create({ ...options, socket }) : socket
        if (!stream) throw blocked()
        callback(null, stream)
      } catch (error) {
        socket.destroy()
        throw error
      }
    }).catch(error => callback(error, undefined))
    return undefined
  }
  bound.add(agent)
  return agent
}

export function installDirectNetwork(resolve: Resolve | undefined = process.platform === 'darwin' ? createDirectResolver() : undefined) {
  if (installed) return
  installed = true
  resolveDirect = resolve
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete process.env[key]
  process.env.NO_PROXY = process.env.no_proxy = '*'
  process.env.CMCC_HTTP_PROXY = 'direct'
  // Node 在模块加载时可能已从 NODE_USE_ENV_PROXY 缓存代理，清理环境无法修改已缓存的代理。
  const defaults = { keepAlive: true, timeout: 5000 }
  const proxyCached = (agent: http.Agent) => (agent as { options?: { proxyEnv?: object } }).options?.proxyEnv
  if (proxyCached(http.globalAgent)) http.globalAgent = new http.Agent(defaults)
  if (proxyCached(https.globalAgent)) https.globalAgent = new https.Agent(defaults)
  serverDirectAgent(http.globalAgent)
  serverDirectAgent(https.globalAgent)
  const connect = buildConnector({})
  setGlobalDispatcher(new Agent({
    connect(options, done) {
      if (!resolve || local(options.hostname)) return connect(options, done)
      if (options.httpSocket) return done(blocked(), null)
      const secure = options.protocol === 'https:'
      void dial(resolve, options.hostname, Number(options.port || (secure ? 443 : 80))).then(socket => {
        try {
          if (secure) return connect({ ...options, httpSocket: socket }, done)
          socket.setNoDelay(true).setKeepAlive(true, 1000)
          done(null, socket)
        } catch (error) {
          socket.destroy()
          throw error
        }
      }).catch(error => done(error, null))
    },
  }))
}
