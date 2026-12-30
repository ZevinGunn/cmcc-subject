import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { directChanged, directSample, inspectDirect, inspectApplicationProxy } from './tunnel-direct.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const TARGETS = [
  { name: 'cmcc-main-tunnel-backup', port: 20245, domain: 'home.1008086.xyz', origin: 3101 },
  { name: 'bmcc-tunnel', port: 20242, domain: 'bmcc.1008086.xyz', origin: 8788 },
  { name: 'shanxi-tunnel', port: 20243, domain: 'shanxi.1008086.xyz', origin: 4319 },
  { name: 'ct189-tunnel', port: 20244, domain: 'ct189.1008086.xyz', origin: 5710 },
]
export const POLICY = { failures: 3, interval: 45000, grace: 120000, cooldown: 900000, maxPerHour: 2 }
export const runtimeDirectory = () => path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'cmcc-tunnel-guard')

export function decide(previous = {}, observation, now) {
  const recentActions = (previous.actions || []).filter(time => now - time < 3600000 && time <= now)
  const state = { ...previous, actions: recentActions, checkedAt: now, status: observation.status, failures: 0, limited: false }
  if (!['disconnected', 'missing', 'errored'].includes(observation.status)) return { state }
  if (observation.status === 'disconnected' && !observation.networkUp) return { state: { ...state, status: 'network-unavailable' } }
  if (observation.status !== 'missing' && now - observation.uptime < POLICY.grace) return { state: { ...state, status: 'starting' } }
  const continuous = previous.status === observation.status && previous.pid === observation.pid
    && now - previous.checkedAt <= 300000 && now >= previous.checkedAt
  const newSample = !continuous || now - (previous.sampleAt || 0) >= POLICY.interval
  state.failures = continuous ? (previous.failures || 0) + Number(newSample) : 1
  state.pid = observation.pid
  state.sampleAt = newSample ? now : previous.sampleAt
  if (state.failures < POLICY.failures) return { state }
  if (recentActions.length >= POLICY.maxPerHour || now - (previous.lastActionAt ?? -Infinity) < POLICY.cooldown) {
    return { state: { ...state, limited: true } }
  }
  state.actions = [...recentActions, now]
  state.lastActionAt = now
  state.failures = 0
  return { state, action: observation.status === 'missing' ? 'restore' : 'restart' }
}

export function restoreOptions(saved) {
  if (!saved?.name || !path.isAbsolute(saved.pm_exec_path || '') || !path.isAbsolute(saved.pm_cwd || '') || saved.status !== 'online') {
    throw new Error('恢复快照无有效在线进程配置')
  }
  // Restore the saved application options, not a guessed command or environment.
  const { pm_id, pid, status, pm_uptime, created_at, restart_time, unstable_restarts, prev_restart_delay, ...options } = saved
  return { ...options, script: saved.pm_exec_path, cwd: saved.pm_cwd, interpreter: saved.exec_interpreter }
}

export function atomicJson(file, data) {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('巡检状态或快照不可读，未执行自动恢复') }
}
export function lock(directory) {
  const file = path.join(directory, 'cycle.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const descriptor = fs.openSync(file, 'wx', 0o600)
      fs.writeFileSync(descriptor, String(process.pid)); fs.closeSync(descriptor)
      return () => fs.unlinkSync(file)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const pid = Number(fs.readFileSync(file, 'utf8'))
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('巡检锁无效，未执行恢复')
      try { process.kill(pid, 0); return null }
      catch (failure) { if (failure.code !== 'ESRCH') return null; fs.unlinkSync(file) }
    }
  }
  return null
}

export function pm2Command(config, args) {
  try { return execFileSync(config.node, [config.pm2, ...args], {
    encoding: 'utf8', timeout: 45000, maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, PM2_HOME: config.pm2Home }, stdio: ['ignore', 'pipe', 'pipe'],
  }) } catch { throw new Error(`PM2 ${args[0]} 执行失败`) }
}
function pm2Processes(config) {
  // A freshly spawned daemon can print startup notices before the JSON line.
  return JSON.parse(pm2Command(config, ['jlist', '--silent']).trim().split(/\r?\n/).at(-1))
}
export async function recover(config, { name, action }, saved, observation, directory) {
  const latest = pm2Processes(config).find(item => item.name === name)
  if (action === 'restart') {
    if (!latest || ['stopped', 'stopping'].includes(latest.pm2_env.status) || latest.pid !== observation?.pid) return 'skipped'
    pm2Command(config, ['restart', String(latest.pm_id)])
  } else {
    if (latest) return 'skipped'
    const entry = saved.find(item => item.name === name && item.status === 'online')
    const temporary = path.join(directory, `restore-${process.pid}.json`)
    try {
      atomicJson(temporary, { apps: [restoreOptions(entry)] })
      pm2Command(config, ['start', temporary, '--only', name])
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  }
}

async function probe(url, timeout = 5000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout), cache: 'no-store', redirect: 'manual' })
    const text = await response.text()
    return { status: response.status, text }
  } catch { return { status: 0, text: '' } }
}
function ownsMetricsPort(pid, port) {
  try {
    const output = execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-Fp'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
    const pids = [...new Set([...output.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1])))]
    return pids.length === 1 && pids[0] === pid
  } catch { return false }
}
export async function observe(target, processInfo, now = Date.now()) {
  const [ready, metrics, origin, edge] = await Promise.all([
    probe(`http://127.0.0.1:${target.port}/ready`, 2000),
    probe(`http://127.0.0.1:${target.port}/metrics`, 2000),
    probe(`http://127.0.0.1:${target.origin}/api/health`, 2000),
    probe(`https://${target.domain}/api/health?tunnel_guard=${Math.floor(now / 60000)}`),
  ])
  const connections = Number(metrics.text.match(/^cloudflared_tunnel_ha_connections\s+([\d.]+)/m)?.[1] || 0)
  const ownership = processInfo?.pid > 0 && ownsMetricsPort(processInfo.pid, target.port)
  let expectedBinary = true
  if (processInfo) {
    try { expectedBinary = fs.realpathSync(processInfo.pm2_env.pm_exec_path) === fs.realpathSync('/opt/homebrew/bin/cloudflared') }
    catch { expectedBinary = false }
  }
  let status = !processInfo ? 'missing' : processInfo.pm2_env.status === 'stopped' || processInfo.pm2_env.status === 'stopping' ? 'stopped'
    : !expectedBinary ? 'config-conflict'
    : processInfo.pm2_env.status === 'errored' ? 'errored'
    : ready.status === 200 && connections > 0 && ownership ? 'healthy'
    : ready.status > 0 && !ownership ? 'port-conflict' : 'disconnected'
  if (status === 'healthy' && /error\s*code\s*:\s*1033\b|error\s+1033\b/i.test(edge.text)) status = 'edge-routing-error'
  else if (status === 'healthy' && (origin.status !== 200 || edge.status !== 200)) status = 'origin-or-edge-error'
  return { status, pid: processInfo?.pid || 0, uptime: processInfo?.pm2_env.pm_uptime || 0,
    ready: ready.status, connections, ownership, origin: origin.status, edge: edge.status }
}

export async function cycle({ previous = {}, observations, missingApps = [], networkUp, now, apply, persist, act }) {
  const state = { version: 1, checkedAt: now, targets: {}, results: [],
    direct: previous.direct, applicationProxy: previous.applicationProxy }
  const actions = []
  for (const [name, observed] of Object.entries(observations)) {
    const decision = decide(previous.targets?.[name], { ...observed, networkUp }, now)
    state.targets[name] = { ...decision.state, observation: observed }
    if (decision.action) actions.push({ name, action: decision.action })
  }
  for (const name of missingApps) {
    const decision = decide(previous.targets?.[name], { status: 'missing', pid: 0 }, now)
    state.targets[name] = decision.state
    if (decision.action) actions.push({ name, action: 'restore' })
  }
  if (apply) {
    // Reserve the cooldown before any side effect, including failed recovery.
    await persist(state)
    for (const action of actions) {
      try { const result = await act(action); state.results.push({ ...action, ok: true, ...(result === 'skipped' ? { skipped: true } : {}) }) }
      catch { state.results.push({ ...action, ok: false }) }
    }
    await persist(state)
  }
  return { state, proposedActions: actions }
}

export async function run({ apply = false, directory = runtimeDirectory() } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (fs.existsSync(path.join(directory, 'PAUSED'))) return { paused: true }
  const release = apply ? lock(directory) : () => {}
  if (!release) return { busy: true }
  try {
    const config = readJson(path.join(directory, 'config.json'), null)
    if (!config) throw new Error('尚未安装巡检服务')
    const now = Date.now(), previous = readJson(path.join(directory, 'status.json'), {})
    const processes = pm2Processes(config)
    const saved = readJson(path.join(config.pm2Home, 'dump.pm2'), [])
    const manifest = readJson(path.join(ROOT, 'project-manager/services.json'), null)
    const publicApps = new Set(manifest.services.filter(item => item.exposure === 'public').map(item => item.pm2Name))
    const allowed = new Set([...TARGETS.map(item => item.name), ...publicApps])
    const observations = Object.fromEntries(await Promise.all(TARGETS.map(async target => [target.name, await observe(target, processes.find(item => item.name === target.name), now)])))
    const ready = Object.values(observations).some(item => item.ready === 200 && item.connections > 0 && item.ownership)
    const network = ready ? [] : await Promise.all(['https://www.cloudflare.com/cdn-cgi/trace', 'https://one.one.one.one/cdn-cgi/trace'].map(url => probe(url, 3000)))
    const networkUp = ready || network.some(item => item.status >= 200 && item.status < 500)
    const missingApps = saved.filter(item => item.status === 'online' && allowed.has(item.name) && !TARGETS.some(target => target.name === item.name)
      && !processes.some(processInfo => processInfo.name === item.name)).map(item => item.name)
    const log = data => {
      const file = path.join(directory, 'events.jsonl')
      if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.previous`)
      fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...data }) + '\n', { mode: 0o600 })
    }
    const persist = state => atomicJson(path.join(directory, 'status.json'), { ...state, revision: config.revision })
    const result = await cycle({ previous, observations, missingApps, networkUp, now, apply, persist,
      act: async ({ name, action }) => {
        if (!allowed.has(name)) throw new Error('目标不在允许清单')
        return recover(config, { name, action }, saved, observations[name], directory)
      },
    })
    if (apply) {
      for (const action of result.state.results) log(action)
      for (const [name, value] of Object.entries(result.state.targets)) {
        if (value.status !== previous.targets?.[name]?.status) log({ name, status: value.status })
      }
    }
    // The root connector is observed alongside PM2 tunnels, never added to recovery targets.
    const [direct, applicationProxy] = await Promise.all([
      directSample(apply ? previous.direct : undefined, now,
        () => inspectDirect([20241, ...TARGETS.map(target => target.port)])),
      directSample(apply ? previous.applicationProxy : undefined, now,
        () => inspectApplicationProxy(publicApps, processes)),
    ])
    Object.assign(result.state, { direct, applicationProxy })
    if (apply && (direct !== previous.direct || applicationProxy !== previous.applicationProxy)) {
      persist(result.state)
      if (directChanged(previous.direct, direct)) log({ name: 'public-direct', ...direct })
      if (directChanged(previous.applicationProxy, applicationProxy)) log({ name: 'application-proxy', ...applicationProxy })
    }
    return result
  } finally { release() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const mode = process.argv[2] || '--check'
  if (!['--check', '--once', '--status'].includes(mode)) { console.error('使用 --check、--once 或 --status'); process.exitCode = 1 }
  else if (mode === '--status') console.log(JSON.stringify(readJson(path.join(runtimeDirectory(), 'status.json'), {}), null, 2))
  else run({ apply: mode === '--once' }).then(result => {
    if (mode === '--check') console.log(JSON.stringify(result, null, 2))
  }).catch(() => { console.error('隧道巡检失败，请检查本地配置、权限及状态文件'); process.exitCode = 1 })
}
