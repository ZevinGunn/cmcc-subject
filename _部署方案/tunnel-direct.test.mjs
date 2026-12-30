import assert from 'node:assert/strict'
import { test } from 'node:test'
import { directChanged, directSample, inspectApplicationProxy, inspectDirect } from './tunnel-direct.mjs'
import { cycle } from './tunnel-guard.mjs'

const proxy = `  HTTPEnable : 1
  ExceptionsList : <array> {
    0 : 1008086.xyz
    1 : *.1008086.xyz
  }`
const links = `cloudflared.410,,,
tcp4 192.0.2.1:49123<->203.0.113.42:7844,en0,Established,
tcp4 127.0.0.1:20241<->*:*,lo0,Listen,
cloudflared.402,,,
tcp4 127.0.0.1:20242<->*:*,lo0,Listen,
tcp6 2001:db8::1.50234<->2001:db8::2.7844,en1,Established,
tcp4 127.0.0.1:23332<->127.0.0.1:80,lo0,Established,
cloudflared.444,,,
tcp4 127.0.0.1:20555<->*:*,lo0,Listen,
tcp4 192.0.2.1:49123<->203.0.113.42:7844,utun10,Established,`

function inspect({ system = proxy, sockets = links, route = () => 'interface: en0' } = {}) {
  return inspectDirect([20241, 20242], (file, args) => {
    if (file === '/usr/sbin/scutil') return system
    if (file === '/usr/bin/nettop') return sockets
    assert.equal(file, '/sbin/route')
    return route(args)
  })
}

test('只统计本机发布隧道的双栈连接，忽略其他实例和本地源站', async () => {
  const result = await inspect()
  assert.equal(result.status, 'direct')
  assert.equal(result.bypass, 'present')
  assert.deepEqual(result.links, { expected: 2, connected: 2, physical: 2, other: 0, unknown: 0 })
  assert.equal((await inspect({system: 'HTTPEnable : 0'})).bypass, 'disabled')
})

test('路由、实际连接和系统代理例外分别核对，事件不含地址和原始输出', async () => {
  const result = await inspect({
    system: proxy.replace('*.1008086.xyz', '*.1008086.xyz.invalid'),
    sockets: links.replace(',en1,', ',utun20,'),
    route: args => args.includes('-inet6') ? 'interface: utun20' : 'interface: en0',
  })
  assert.equal(result.status, 'deviation')
  assert.deepEqual(result.issues, ['route-not-physical', 'tunnel-not-physical', 'bypass-missing'])
  assert.ok(result.routes.other > 0 && result.routes.physical > 0)
  assert.equal(result.links.other, 1)
  assert.doesNotMatch(JSON.stringify(result), /203\.0|db8|utun|1008086/)
})

test('探测结果不足时记为未知；错误详情不落盘，最近结果按十分钟复用并记录恢复', async () => {
  const partial = await inspect({ sockets: '', system: '', route: () => '' })
  assert.equal(partial.status, 'unknown')
  assert.deepEqual(partial.issues, ['routes-unverified', 'tunnels-unverified', 'proxy-unverified'])
  const failed = await directSample(undefined, 1, () => { throw new Error('private details') })
  assert.deepEqual(failed, { checkedAt: 1, status: 'unknown', issues: ['inspection-failed'] })
  assert.equal(await directSample(failed, 600000, inspect), failed)
  const healthy = await directSample(failed, 600001, inspect)
  assert.equal(healthy.status, 'direct')
  assert.equal(directChanged(failed, healthy), true)
  assert.equal(directChanged(healthy, await directSample(healthy, 0, inspect)), false)
  assert.equal(directChanged(failed, partial), true)
})

test('直连异常仅记录，不改变现有故障计数、恢复目标或限额', async () => {
  const direct = await inspect({ sockets: links.replace(',en0,', ',utun6,') })
  let previous = { direct }
  const actions = []
  for (let i = 0; i < 4; i++) {
    const { state } = await cycle({
      previous, now: 1000000 + i * 60000, apply: true, networkUp: true,
      observations: { working: {status:'healthy'}, failed: {status:'disconnected', pid: 4, uptime: 1} },
      persist: value => assert.equal(value.direct, direct),
      act: action => actions.push(action),
    })
    previous = state
  }
  assert.deepEqual(actions, [{ name: 'failed', action: 'restart' }])
})

const appProxy = 'HTTPEnable : 1\nHTTPProxy : localhost\nHTTPPort : 8401'
const socketHeader = ',interface,state,\n'
const fixtureApps = [{ name: 'service-a', pid: 100 }, { name: 'not-public', pid: 20 }]
const publicNames = new Set(['service-a'])
const tree = '1 0\n100 1\n20 1\n204 203\n203 100\n'
function checkApps({ system = appProxy, processes = tree, capture = () => socketHeader } = {}) {
  return inspectApplicationProxy(publicNames, fixtureApps, (file, args) => {
    if (file.endsWith('/scutil')) return system
    if (file.endsWith('/ps')) return processes
    assert.equal(file, '/usr/bin/nettop')
    return capture(args.filter((arg, i) => args[i - 1] === '-p'))
  })
}

test('仅识别公网应用及其浏览器后代连接启用的本地代理，保留服务名和连接数', async () => {
  const sample = await checkApps({ capture: pids => {
    assert.deepEqual(pids.sort(), ['100', '203', '204'])
    return socketHeader + `browser.204,,,
tcp4 127.0.0.1:39123<->127.0.0.1:8401,lo0,Established,
tcp6 ::1.39124<->::1.8401,lo0,Established,
tcp4 127.0.0.1:39125<->127.0.0.1:5400,lo0,Established,
tcp4 192.0.2.1:39126<->203.0.113.10:8401,en0,Established,
tcp4 127.0.0.1:39127<->127.0.0.1:8401,lo0,CloseWait,
private.20,,,
tcp4 127.0.0.1:39000<->127.0.0.1:8401,lo0,Established,`
  } })
  assert.deepEqual(sample, { status: 'observed', issues: [], checked: 1, expected: 1, byService: { 'service-a': 2 } })
  assert.ok(directChanged(sample, { ...sample, byService: { 'service-b': 2 } }))
})

test('超过单次进程选项上限时分批，从最后一批识别代理连接', async () => {
  const processes = tree + Array.from({ length: 32 }, (_, i) => (300 + i) + ' 100').join('\n')
  let batches = 0
  const sample = await checkApps({ processes, capture: pids => {
    batches++
    assert.ok(pids.length <= 16)
    return socketHeader + (pids.includes('331') ? 'worker.331,,,\ntcp4 127.0.0.1:33333<->127.0.0.1:8401,lo0,Established,' : '')
  } })
  assert.equal(batches, 3)
  assert.equal(sample.status, 'observed')
  assert.equal(sample.byService['service-a'], 1)
})

test('区分未发现、代理未启用、缺失采样及检查失败，异常不触发重启', async () => {
  assert.equal((await checkApps()).status, 'none-observed')
  assert.equal((await checkApps({ system: 'HTTPEnable : 0' })).status, 'disabled')
  for (const options of [{ system: '' }, { system: 'ProxyAutoConfigEnable : 1' }, { processes: '' }, { capture: () => '' }]) {
    assert.equal((await checkApps(options)).status, 'unknown')
  }
  const failed = await directSample(undefined, 1, () => checkApps({ capture: () => { throw new Error('private') } }))
  assert.deepEqual(failed, { checkedAt: 1, status: 'unknown', issues: ['inspection-failed'] })
  const result = await cycle({ previous: { applicationProxy: failed }, now: 1, observations: { site: { status: 'healthy' } } })
  assert.deepEqual(result.proposedActions, [])
  assert.deepEqual(result.state.applicationProxy, failed)
})
