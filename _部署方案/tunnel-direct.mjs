import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const interval = 10 * 60 * 1000
const physical = name => /^en\d+$/.test(name)

// Never persist unfiltered output, command arguments or errors from the OS.
async function command(binary, args) {
  try {
    const result = await execute(binary, args, { timeout: 2500, maxBuffer: 512 * 1024 })
    return result.stdout
  } catch { return '' }
}

function tunnelLinks(report, ports) {
  const result = { expected: ports.length, connected: 0, physical: 0, other: 0, unknown: 0 }
  const seen = new Set()
  for (const process of report.split(/^cloudflared\.\d+,.*$/m).slice(1)) {
    const port = Number(process.match(/^tcp4 127\.0\.0\.1:(\d+)<->[^,]*,lo0,Listen,/m)?.[1])
    if (!ports.includes(port)) continue
    for (const [, name] of process.matchAll(/^tcp[46] [^,]*<->[^,]*[:.]7844,([^,]*),Established,/gm)) {
      seen.add(port)
      if (!name) result.unknown++
      else if (physical(name)) result.physical++
      else result.other++
    }
  }
  result.connected = seen.size
  return result
}

function systemBypass(report, domains) {
  if (!/^\s*\w+Enable\s*:\s*[01]\s*$/m.test(report)) return 'unknown'
  if (!/^\s*(?:HTTP|HTTPS|SOCKS|ProxyAutoConfig|ProxyAutoDiscovery)Enable\s*:\s*1\s*$/m.test(report)) return 'disabled'
  const list = report.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/)?.[1] || ''
  const entries = new Set([...list.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)].map(match => match[1].toLowerCase()))
  return domains.every(domain => entries.has(domain)) ? 'present' : 'missing'
}

export async function inspectDirect(ports, read = command) {
  const config = JSON.parse(await readFile(new URL('./flclash-public.json', import.meta.url), 'utf8'))
  const edges = [...new Set(Object.values(config.edges).flat())]
  if (!edges.length || !edges.every(ip => isIP(ip)) || !config.systemBypass.length) throw new Error('直连清单不完整')
  const routes = { total: edges.length, physical: 0, other: 0, unknown: 0 }
  const [sockets, proxy] = await Promise.all([
    read('/usr/bin/nettop', ['-n', '-L', '1', '-m', 'tcp', '-p', 'cloudflared', '-J', 'interface,state']),
    read('/usr/sbin/scutil', ['--proxy']),
  ])
  // Limit concurrent route lookups and stop early if the OS tool is unresponsive.
  const deadline = Date.now() + 4500
  async function worker() {
    while (edges.length && Date.now() < deadline) {
      const ip = edges.pop()
      const output = await read('/sbin/route', ['-n', 'get', ...(isIP(ip) === 6 ? ['-inet6'] : []), ip])
      const name = output.match(/^\s*interface:\s*(\S+)/m)?.[1]
      if (!name) routes.unknown++
      else if (physical(name)) routes.physical++
      else routes.other++
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  routes.unknown += edges.length
  const links = tunnelLinks(sockets, ports)
  const bypass = systemBypass(proxy, config.systemBypass)
  const issues = []
  if (routes.other) issues.push('route-not-physical')
  if (links.other) issues.push('tunnel-not-physical')
  if (bypass === 'missing') issues.push('bypass-missing')
  const drift = issues.length > 0
  if (routes.unknown) issues.push('routes-unverified')
  if (links.unknown || links.connected !== links.expected) issues.push('tunnels-unverified')
  if (bypass === 'unknown') issues.push('proxy-unverified')
  return { status: drift ? 'deviation' : issues.length ? 'unknown' : 'direct', issues, routes, links, bypass }
}

export async function directSample(previous, now, inspect) {
  if (previous && now >= previous.checkedAt && now - previous.checkedAt < interval) return previous
  try { return { checkedAt: now, ...await inspect() } }
  catch { return { checkedAt: now, status: 'unknown', issues: ['inspection-failed'] } }
}

export function directChanged(previous, current) {
  return previous?.status !== current.status || String(previous?.issues) !== String(current.issues)
    || String(Object.keys(previous?.byService || {}).sort()) !== String(Object.keys(current.byService || {}).sort())
}

// Keep gateway checks distinct from observations of the apps and their browser workers.
function proxyEndpoints(report) {
  const fields = new Map([...report.matchAll(/^\s*(\w+)\s*:\s*(\S+)\s*$/gm)].map(m => [m[1], m[2]]))
  const endpoints = new Set()
  const protocols = ['HTTP', 'HTTPS', 'SOCKS']
  let incomplete = !protocols.some(key => fields.has(key + 'Enable'))
    || ['ProxyAutoConfigEnable', 'ProxyAutoDiscoveryEnable'].some(key => fields.get(key) === '1')
  for (const protocol of protocols) {
    if (fields.get(protocol + 'Enable') !== '1') continue
    const host = fields.get(protocol + 'Proxy')?.toLowerCase()
    const port = Number(fields.get(protocol + 'Port'))
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)
      || !Number.isInteger(port) || port < 1 || port > 65535) {
      incomplete = true
      continue
    }
    if (host === 'localhost' || host === '127.0.0.1') endpoints.add('127.0.0.1:' + port)
    if (host !== '127.0.0.1') endpoints.add('::1.' + port)
  }
  return { endpoints, incomplete }
}

export async function inspectApplicationProxy(names, processes, read = command) {
  const { endpoints, incomplete } = proxyEndpoints(await read('/usr/sbin/scutil', ['--proxy']))
  const issues = incomplete ? ['proxy-settings-unverified'] : []
  if (!endpoints.size) return { status: incomplete ? 'unknown' : 'disabled', issues }
  const table = await read('/bin/ps', ['-A', '-o', 'pid=,ppid='])
  const parents = new Map([...table.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)].map(m => [Number(m[1]), Number(m[2])]))
  const owners = new Map(processes.filter(p => names.has(p.name) && p.pid > 1 && parents.has(p.pid))
    .map(p => [p.pid, p.name]))
  const checked = new Set(owners.values()).size
  if (!checked) return { status: 'unknown', issues: ['processes-unverified'] }
  if (checked !== names.size) issues.push('processes-unverified')
  // The process table is not ordered by ancestry. Never attach unrelated browser instances.
  for (const pid of parents.keys()) {
    let root = pid
    const visited = new Set()
    while (root > 1 && !owners.has(root) && !visited.has(root)) {
      visited.add(root)
      root = parents.get(root)
    }
    if (owners.has(root)) owners.set(pid, owners.get(root))
  }
  const byService = {}
  const pids = [...owners.keys()]
  const deadline = Date.now() + 4500
  // nettop rejects long lists of process selectors on macOS.
  for (let offset = 0; offset < pids.length; offset += 16) {
    const batch = pids.slice(offset, offset + 16)
    const sockets = Date.now() < deadline && await read('/usr/bin/nettop', ['-n', '-L', '1', '-m', 'tcp', '-J', 'interface,state',
      ...batch.flatMap(pid => ['-p', String(pid)])])
    if (!sockets || !/^,interface,state,/m.test(sockets)) {
      issues.push('sockets-unverified')
      break
    }
    let owner
    for (const line of sockets.split('\n')) {
      if (!/^tcp[46] /.test(line)) {
        const pid = Number(line.match(/\.(\d+),,,/)?.[1])
        owner = batch.includes(pid) ? owners.get(pid) : undefined
        continue
      }
      const remote = line.match(/<->([^,]+),lo0,Established,/)?.[1]
      if (owner && endpoints.has(remote)) byService[owner] = (byService[owner] || 0) + 1
    }
  }
  const status = Object.keys(byService).length ? 'observed' : issues.length ? 'unknown' : 'none-observed'
  return { status, issues, checked, expected: names.size, byService }
}
