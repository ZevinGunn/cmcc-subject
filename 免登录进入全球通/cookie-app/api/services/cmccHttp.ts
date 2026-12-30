import https from 'node:https'
import crypto from 'node:crypto'
import dns from 'node:dns'
import { serverDirectAgent, serverDirectEnabled } from './directNetwork.js'
import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { HttpsProxyAgent } from 'https-proxy-agent'

const gunzip = promisify(zlib.gunzip)
const inflate = promisify(zlib.inflate)
const brotliDecompress = promisify(zlib.brotliDecompress)

type CachedLookup = {
  expiresAt: number
  address: string
  family: number
}

const DNS_CACHE_TTL_MS = 30_000
const dnsCache = new Map<string, CachedLookup>()

function cachedLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
) {
  const key = `${hostname}|${options.family || 0}`
  const cached = dnsCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    if (options.all) return callback(null, [{ address: cached.address, family: cached.family }])
    return callback(null, cached.address, cached.family)
  }
  // The macOS network extension currently supplies a virtual AAAA mapping for
  // these upstreams. Keep the Agent on IPv4 and preserve Node's all:true
  // callback shape so it does not retry the unstable AAAA path.
  dns.lookup(hostname, { ...options, family: options.family || 4 }, (error, address, family) => {
    if (error) return callback(error, '', 0)
    const item = Array.isArray(address) ? address[0] : { address, family }
    if (item?.address) dnsCache.set(key, { address: item.address, family: item.family, expiresAt: Date.now() + DNS_CACHE_TTL_MS })
    if (options.all) return callback(null, Array.isArray(address) ? address : [{ address, family }])
    callback(null, Array.isArray(address) ? address[0]?.address || '' : address, Array.isArray(address) ? address[0]?.family || 4 : family)
  })
}

const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 16,
  maxFreeSockets: 8,
  lookup: cachedLookup,
})

// 独立调试脚本仍可显式指定代理。已启动的 API 服务不继承系统分流规则。
function resolveSystemHttpsProxy(): string | undefined {
  if (serverDirectEnabled()) return undefined
  const configured = (process.env.CMCC_HTTP_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy)?.trim()
  return configured && !/^(direct|none|off|disabled)$/i.test(configured) ? configured : undefined
}

type ProxyTransport = { url: string; agent: HttpsProxyAgent<string>; retryAfter: number }
let proxyTransport: ProxyTransport | undefined
let lastTransport: string | undefined

function getProxyTransport(): ProxyTransport | undefined {
  const url = resolveSystemHttpsProxy()
  if (!url) return undefined
  if (proxyTransport?.url !== url) {
    proxyTransport = { url, agent: new HttpsProxyAgent(url), retryAfter: 0 }
  }
  return proxyTransport.retryAfter > Date.now() ? undefined : proxyTransport
}

function isRefusedLoopbackProxy(error: unknown, proxy: ProxyTransport): boolean {
  const err = error as NodeJS.ErrnoException & { address?: string; port?: number }
  const url = new URL(proxy.url)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const isLoopback = (address: string) => address === '::1' || /^127(?:\.\d{1,3}){3}$/.test(address)
  return err?.code === 'ECONNREFUSED'
    && (host === 'localhost' || isLoopback(host))
    && isLoopback(err.address || '')
    && err.port === Number(url.port || (url.protocol === 'https:' ? 443 : 80))
}

class LocalProxyConnectionRefused extends Error {}

type HttpMethod = 'GET' | 'POST'

function debugLogRequest(args: {
  url: string
  method: HttpMethod
  headers?: Record<string, string | number | string[] | undefined>
}): void {
  console.log(`[cmcc-http] --> ${args.method} ${redactUrl(args.url)}`)
  console.log(`[cmcc-http] --> headers ${JSON.stringify(redactHeaders(args.headers ?? {}))}`)
}

function debugLogResponse(args: {
  url: string
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  bodyText: string
}): void {
  console.log(`[cmcc-http] <-- ${args.statusCode} ${redactUrl(args.url)}`)
  console.log(`[cmcc-http] <-- headers ${JSON.stringify(redactHeaders(args.headers ?? {}))}`)
}

function debugLogError(args: {
  url: string
  method: HttpMethod
  error: unknown
}): void {
  const raw = args.error instanceof Error ? args.error.stack || args.error.message : String(args.error)
  const message = raw.replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactUrl(url))
  console.error(`[cmcc-http] xx ${args.method} ${redactUrl(args.url)} ${message}`)
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase()
      if (lower.includes('token') || lower.includes('ticket') || lower.includes('code')) {
        parsed.searchParams.set(key, `[redacted:${parsed.searchParams.get(key)?.length ?? 0}]`)
      }
    }
    return parsed.toString()
  } catch {
    return url.replace(/([?&][^=]*(?:token|ticket|code)[^=]*=)[^&]+/gi, '$1[redacted]')
  }
}

function redactHeaders(
  headers: Record<string, string | number | string[] | undefined>,
): Record<string, string | number | string[] | undefined> {
  const out: Record<string, string | number | string[] | undefined> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (
      lower === 'cookie' ||
      lower === 'set-cookie' ||
      lower === 'phone' ||
      lower === 'coc-aurora' ||
      lower === 'coc-meteor' ||
      lower.includes('authorization') ||
      lower.includes('token')
    ) {
      out[key] = Array.isArray(value)
        ? value.map((item) => `[redacted:${String(item).length}]`)
        : `[redacted:${String(value ?? '').length}]`
      continue
    }
    if (lower === 'location' || lower === 'referer' || lower === 'referrer') {
      out[key] = Array.isArray(value)
        ? value.map((item) => redactUrl(String(item)))
        : redactUrl(String(value ?? ''))
      continue
    }
    out[key] = value
  }
  return out
}

export type HttpResponse = {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  bodyText: string
  bodyBuffer: Buffer
}

type HttpRequestArgs = {
  url: string
  method: HttpMethod
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  allowUnsafeLegacyRenegotiation?: boolean
}

export async function httpsRequestText(args: HttpRequestArgs): Promise<HttpResponse> {
  const proxy = args.allowUnsafeLegacyRenegotiation ? undefined : getProxyTransport()
  const agent = args.allowUnsafeLegacyRenegotiation
    ? new https.Agent({
        keepAlive: true,
        maxSockets: 16,
        maxFreeSockets: 8,
        lookup: cachedLookup,
        secureOptions:
          crypto.constants.SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION |
          crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
      })
    : proxy?.agent || sharedHttpsAgent
  const transport = proxy ? 'proxy' : 'direct'
  if (transport !== lastTransport) {
    console.info('[cmcc-http]', JSON.stringify({ transport }))
    lastTransport = transport
  }

  try {
    return await requestWithAgent(args, agent, proxy)
  } catch (error) {
    if (!(error instanceof LocalProxyConnectionRefused) || !proxy) throw error
    proxy.retryAfter = Date.now() + 30_000
    console.warn('[cmcc-http] 本地代理连接被拒绝，临时直连，30秒后重新检测代理')
    // ECONNREFUSED occurred before a tunnel/socket existed, so no upstream
    // request (including a POST) was delivered. Never retry ambiguous failures.
    return await requestWithAgent(args, sharedHttpsAgent)
  }
}

async function requestWithAgent(
  args: HttpRequestArgs,
  agent: https.Agent | HttpsProxyAgent<string>,
  proxy?: ProxyTransport,
): Promise<HttpResponse> {
  const timeoutMs = args.timeoutMs ?? 10000
  return await new Promise<HttpResponse>((resolve, reject) => {
    let socketAssigned = false
    const req = https.request(
      args.url,
      {
        method: args.method,
        headers: args.headers,
        agent: proxy ? agent : serverDirectAgent(agent),
      },
      async (res) => {
        try {
          const chunks: Buffer[] = []
          res.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
          res.on('error', reject)
          res.on('end', async () => {
            try {
              const raw = Buffer.concat(chunks)
              const encoding = String(res.headers['content-encoding'] ?? '')
                .split(',')[0]
                .trim()
                .toLowerCase()

              let decoded = raw
              if (encoding === 'gzip') decoded = await gunzip(raw)
              else if (encoding === 'deflate') decoded = await inflate(raw)
              else if (encoding === 'br') decoded = await brotliDecompress(raw)

              const result: HttpResponse = {
                statusCode: res.statusCode ?? 0,
                headers: res.headers as Record<string, string | string[] | undefined>,
                bodyText: decoded.toString('utf8'),
                bodyBuffer: decoded,
              }

              debugLogResponse({
                url: args.url,
                statusCode: result.statusCode,
                headers: result.headers,
                bodyText: result.bodyText,
              })

              resolve(result)
            } catch (e) {
              debugLogError({ url: args.url, method: args.method, error: e })
              reject(e)
            }
          })
        } catch (e) {
          debugLogError({ url: args.url, method: args.method, error: e })
          reject(e)
        }
      },
    )

    debugLogRequest({
      url: args.url,
      method: args.method,
      headers: req.getHeaders(),
    })

    req.on('socket', () => { socketAssigned = true })
    req.setTimeout(timeoutMs, () => {
      const error = new Error('UPSTREAM_TIMEOUT')
      debugLogError({ url: args.url, method: args.method, error })
      req.destroy(error)
    })

    req.on('error', (error) => {
      debugLogError({ url: args.url, method: args.method, error })
      reject(proxy && !socketAssigned && isRefusedLoopbackProxy(error, proxy)
        ? new LocalProxyConnectionRefused('LOCAL_PROXY_CONNECTION_REFUSED')
        : error)
    })
    if (args.body) req.write(args.body)
    req.end()
  })
}

export const __test__ = {
  redactHeaders,
  redactUrl,
}
