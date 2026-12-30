import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { decide, cycle, lock, restoreOptions, atomicJson, pm2Command, recover } from './tunnel-guard.mjs'
import { agentPlist } from './setup-tunnel-guard.mjs'

const base = 1800000000000
const disconnected = { status: 'disconnected', pid: 42, uptime: base - 600000, networkUp: true }
function repeat(observation, count = 3, start = {}, time = base) {
  let result = { state: start }
  for (let index = 0; index < count; index++) result = decide(result.state, observation, time + index * 60000)
  return result
}
test('连续三次独立故障样本才重启，瞬时故障或重复执行不计三次', () => {
  assert.equal(repeat(disconnected, 2).action, undefined)
  assert.equal(repeat(disconnected).action, 'restart')
  let state = decide({}, disconnected, base).state
  for (let i = 0; i < 5; i++) state = decide(state, disconnected, base + 1000).state
  assert.equal(state.failures, 1)
  assert.equal(decide(state, { status: 'healthy' }, base + 60000).state.failures, 0)
})
test('断网、手动停止、端口冲突、后端 502 或公网路由错误不重启隧道', () => {
  for (const status of ['healthy', 'stopped', 'port-conflict', 'config-conflict', 'origin-or-edge-error', 'edge-routing-error']) {
    assert.equal(repeat({ ...disconnected, status }).action, undefined)
  }
  const offline = repeat({ ...disconnected, networkUp: false })
  assert.equal(offline.action, undefined)
  assert.equal(offline.state.status, 'network-unavailable')
  assert.equal(repeat({ ...disconnected, uptime: base }, 2).state.status, 'starting')
})
test('睡眠恢复或进程已替换时重新累计，不沿用旧故障计数', () => {
  const previous = repeat(disconnected, 2).state
  assert.equal(decide(previous, disconnected, base + 600000).state.failures, 1)
  assert.equal(decide(previous, { ...disconnected, pid: 43 }, base + 120000).state.failures, 1)
})
test('15 分钟冷却和每小时两次上限持久保存，重启失败也受限', () => {
  const first = repeat(disconnected)
  assert.equal(repeat(disconnected, 3, first.state, base + 180000).action, undefined)
  const second = repeat(disconnected, 3, first.state, base + 1100000)
  assert.equal(second.action, 'restart')
  const limited = repeat(disconnected, 3, second.state, base + 2400000)
  assert.equal(limited.action, undefined)
  assert.equal(limited.state.limited, true)
})
test('缺失服务只恢复自身，正常或手动停止的服务不被重启；先保存限流再操作', async () => {
  let previous = {}, events = []
  for (let index = 0; index < 3; index++) {
    const result = await cycle({ previous, observations: { missing: { status: 'missing', pid: 0 }, healthy: { status: 'healthy' }, stopped: { status: 'stopped' } },
      missingApps: ['missing-api'], networkUp: true, now: base + index * 60000, apply: true,
      persist: () => events.push('persist'), act: action => { events.push(action); throw new Error('fixture failure') } })
    previous = result.state
  }
  assert.deepEqual(events.filter(item => typeof item === 'object'), [{ name: 'missing', action: 'restore' }, { name: 'missing-api', action: 'restore' }])
  assert.equal(events.at(-4), 'persist')
  assert.ok(previous.results.every(item => item.ok === false))
  assert.equal(previous.targets.missing.lastActionAt, base + 120000)
  events = []
  await cycle({ previous, observations: { missing: { status: 'missing', pid: 0 } }, networkUp: true, now: base + 180000, apply: false,
    persist: () => events.push('persist'), act: action => events.push(action) })
  assert.deepEqual(events, [])
})
test('恢复保留快照的目录、解释器、参数和环境，不接受离线或无效快照', () => {
  const entry = { name: 'fixture', status: 'online', pm_exec_path: '/runtime/server.js', pm_cwd: '/project', exec_interpreter: '/runtime/node',
    args: ['--port', '1234'], env: { FIXTURE: 'private' }, pm_id: 42 }
  const options = restoreOptions(entry)
  assert.equal(options.script, entry.pm_exec_path)
  assert.equal(options.cwd, entry.pm_cwd)
  assert.equal(options.interpreter, entry.exec_interpreter)
  assert.deepEqual(options.env, entry.env)
  assert.deepEqual(options.args, entry.args)
  assert.equal(options.pm_id, undefined)
  assert.throws(() => restoreOptions({ ...entry, status: 'stopped' }))
  assert.throws(() => restoreOptions({ ...entry, pm_exec_path: 'relative.js' }))
})
test('独立 launchd 每分钟运行巡检，防睡眠仅接电生效；状态文件权限及互斥锁', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-tunnel-guard-'))
  try {
    atomicJson(path.join(dir, 'status.json'), { healthy: true })
    assert.equal(fs.statSync(path.join(dir, 'status.json')).mode & 0o777, 0o600)
    const release = lock(dir)
    assert.ok(release)
    assert.equal(lock(dir), null)
    release()
    const agent = agentPlist({ label: 'fixture', args: ['/runtime/node', '/A & B/guard.mjs', '--once'], directory: dir, interval: 60 })
    assert.match(agent, /<key>StartInterval<\/key><integer>60<\/integer>/)
    assert.match(agent, /<key>KeepAlive<\/key><false\/>/)
    assert.match(agent, /A &amp; B/)
    const awake = agentPlist({ label: 'awake', args: ['/usr/bin/caffeinate', '-s'], directory: dir, keepAlive: true })
    assert.match(awake, /<string>\/usr\/bin\/caffeinate<\/string><string>-s<\/string>/)
    assert.match(awake, /<key>KeepAlive<\/key><true\/>/)
    fs.writeFileSync(path.join(dir, 'test.plist'), agent)
    execFileSync('/usr/bin/plutil', ['-lint', path.join(dir, 'test.plist')])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('隔离 PM2 中恢复真实缺失进程并保留环境；正常进程和手动停止进程不被重复启动', { skip: process.env.PM2_GUARD_INTEGRATION !== '1' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmcc-guard-pm2-'))
  const config = { node: process.execPath, pm2: fs.realpathSync(execFileSync('/usr/bin/which', ['pm2'], { encoding: 'utf8' }).trim()), pm2Home: path.join(directory, 'pm2') }
  const listing = () => JSON.parse(pm2Command(config, ['jlist', '--silent']).trim().split(/\r?\n/).at(-1))
  const name = 'isolated-guard-fixture', file = path.join(directory, 'fixture.cjs')
  try {
    const require = createRequire(import.meta.url)
    const common = require(path.resolve(path.dirname(config.pm2), '../lib/Common.js'))
    const backupFile = fileURLToPath(new URL('./ecosystem.tunnel-backup.config.cjs', import.meta.url))
    assert.equal(common.isConfigFile(backupFile), 'js', 'PM2 must recognize the actual deployed ecosystem filename')
    assert.equal(require(backupFile).apps[0].name, 'cmcc-main-tunnel-backup')
    fs.writeFileSync(file, 'setInterval(() => {}, 1000)')
    atomicJson(path.join(directory, 'fixture.json'), { apps: [{ name, script: file, cwd: directory, interpreter: process.execPath, env: { GUARD_FIXTURE: 'private-fixture' } }] })
    pm2Command(config, ['start', path.join(directory, 'fixture.json')])
    pm2Command(config, ['save'])
    const saved = JSON.parse(fs.readFileSync(path.join(config.pm2Home, 'dump.pm2'), 'utf8'))
    const original = listing()[0]
    assert.ok(original.pid > 0)
    assert.equal(await recover(config, { name, action: 'restore' }, saved, null, directory), 'skipped')
    assert.equal(listing()[0].pid, original.pid)
    pm2Command(config, ['delete', name])
    await recover(config, { name, action: 'restore' }, saved, null, directory)
    const restored = listing()[0]
    assert.ok(restored.pid > 0 && restored.pid !== original.pid)
    assert.equal(restored.pm2_env.pm_cwd, directory)
    assert.equal(restored.pm2_env.exec_interpreter, process.execPath)
    assert.equal(restored.pm2_env.GUARD_FIXTURE, 'private-fixture')
    assert.equal(fs.existsSync(path.join(directory, `restore-${process.pid}.json`)), false)
    pm2Command(config, ['stop', name])
    assert.equal(await recover(config, { name, action: 'restart' }, saved, { pid: restored.pid }, directory), 'skipped')
    assert.equal(listing()[0].pm2_env.status, 'stopped')
  } finally {
    try { pm2Command(config, ['kill']) } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  }
})
