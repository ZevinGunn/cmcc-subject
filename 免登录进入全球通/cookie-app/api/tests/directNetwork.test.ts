import assert from 'node:assert/strict'
import http from 'node:http'
import tls from 'node:tls'
import { once } from 'node:events'
import { test } from 'node:test'
import { getGlobalDispatcher } from 'undici'
import { createDirectResolver, installDirectNetwork, lastDirectConnection, physicalRoute } from '../services/directNetwork.js'
import { httpsRequestText } from '../services/cmccHttp.js'

const blocked = { code: 'DIRECT_NETWORK_UNAVAILABLE' }

test('只接受物理默认网卡及对应 IPv4 和 DNS，缺少设置时不回退系统解析', async () => {
  const read = (device = 'en2', address = '192.168.8.2', servers = '192.168.8.1') =>
    async (_: string, args: string[]) => {
      if (args[0] === '-n') return '  interface: ' + device
      assert.equal(args[1], device)
      return args[0] === 'getifaddr' ? address : servers
    }
  assert.equal((await physicalRoute(read())).device, 'en2')
  assert.equal((await physicalRoute(read())).localAddress, '192.168.8.2')
  for (const settings of [read('utun8'), read('en0', ''), read('en1', '198.18.9.2'),
    read('en3', '192.168.1.9', ''), read('en2', '192.168.1.2', '127.0.0.1,198.19.9.9')]) {
    await assert.rejects(physicalRoute(settings), blocked)
  }
  await assert.rejects(physicalRoute(async () => { throw new Error('private') }),
    error => error instanceof Error && !error.message.includes('private'))
})

test('内网和回环不依赖外部路由，拒绝虚拟网段与错误解析，失败后可以恢复', async () => {
  let attempts = 0
  const direct = createDirectResolver(async () => {
    if (++attempts === 1) throw new Error('offline')
    return { device: 'en2', localAddress: '192.168.2.3', resolve: async () => ['198.18.9.9', '127.0.0.1'] }
  })
  for (const host of ['localhost', '127.0.0.1', '[::1]', '10.1.2.3', '172.16.1.4', '192.168.1.4']) {
    assert.equal(await direct(host), undefined)
  }
  for (const host of ['198.18.0.1', '198.19.255.255', '2001:db8::1']) await assert.rejects(direct(host), blocked)
  assert.equal(attempts, 0)
  await assert.rejects(direct('example.invalid'), /offline/)
  await assert.rejects(direct('example.invalid'), blocked)
  assert.equal((await direct('192.0.2.3')).address, '192.0.2.3')
  assert.equal(attempts, 2)
})

test('合并并发查找，网络变更后同时淘汰旧 DNS 结果与源地址', async () => {
  let time = 0, reads = 0, queries = 0
  const resolve = createDirectResolver(async () => {
    const index = ++reads
    return {
      device: 'en' + index, localAddress: '192.168.2.' + index,
      resolve: async () => { queries++; return ['192.0.2.' + index] },
    }
  }, () => time)
  const endpoints = await Promise.all(Array.from({ length: 16 }, () => resolve('HOST.invalid')))
  assert.deepEqual(endpoints[0], { device: 'en1', localAddress: '192.168.2.1', address: '192.0.2.1' })
  assert.equal(queries, 1)
  assert.equal(reads, 1)
  time += 30_000
  assert.deepEqual(await resolve('host.invalid'), { device: 'en2', localAddress: '192.168.2.2', address: '192.0.2.2' })
  assert.equal(queries, 2)
})

test('原生 fetch、重定向、HTTP Agent 和专用 HTTPS Agent 均遵守服务直连约束', async t => {
  const calls: string[] = []
  const received: string[] = []
  let remotePort: number
  const server = http.createServer((req, res) => {
    remotePort = req.socket.remotePort
    received.push(req.headers.host.split(':')[0])
    if (req.url === '/redirect') res.writeHead(302, { location: 'http://second.invalid:' + port + '/end' })
    res.end('fixture')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  t.after(async () => {
    await getGlobalDispatcher().close()
    http.globalAgent.destroy()
    server.close()
  })
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
  installDirectNetwork(async host => {
    calls.push(host)
    if (host === 'missing.invalid') return {device:'en9000001', address:'192.0.2.3', localAddress:'192.0.2.1'}
    if (host === 'refuse.invalid') throw Object.assign(new Error('unavailable'), blocked)
    // 仅通过回环监听器检查主机名保留与地址绑定，不发送任何外部请求。
    return { device: 'lo0', address: '127.0.0.1', localAddress: '127.0.0.1' }
  })
  assert.equal(process.env.HTTPS_PROXY, undefined)
  process.env.CMCC_HTTP_PROXY = 'http://127.0.0.1:1'
  assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'fixture')
  assert.deepEqual(calls, [])
  assert.equal(lastDirectConnection(), undefined)
  assert.equal(await (await fetch('http://first.invalid:' + port + '/redirect')).text(), 'fixture')
  await new Promise<void>((resolve, reject) => {
    http.get('http://third.invalid:' + port, res => {
      res.resume()
      res.on('end', resolve)
    }).on('error', reject)
  })
  assert.deepEqual(received, ['127.0.0.1', 'first.invalid', 'second.invalid', 'third.invalid'])
  assert.deepEqual(calls, ['first.invalid', 'second.invalid', 'third.invalid'])
  await assert.rejects(fetch('https://refuse.invalid/'), error =>
    error instanceof TypeError && 'cause' in error && (error.cause as NodeJS.ErrnoException)?.code === blocked.code)
  t.mock.method(console, 'error', () => {})
  for (const legacy of [false, true]) {
    await assert.rejects(httpsRequestText({
      url: 'https://refuse.invalid/', method: 'GET', allowUnsafeLegacyRenegotiation: legacy,
    }), blocked)
  }
  assert.deepEqual(calls.slice(3), Array(3).fill('refuse.invalid'))
  const sample = lastDirectConnection()
  assert.deepEqual(sample, { device: 'lo0', localAddress: '127.0.0.1', localPort: remotePort,
    remoteAddress: '127.0.0.1', connectedAt: sample?.connectedAt })
  assert.ok(Number.isFinite(Date.parse(sample.connectedAt)))
  if (process.platform === 'darwin') {
    await assert.rejects(fetch('http://missing.invalid:' + port), error =>
      error instanceof TypeError && 'cause' in error && (error.cause as NodeJS.ErrnoException)?.code === blocked.code)
    assert.equal(received.length, 4)
  }
  for (const host of ['ip.3322.net', 'checkip.amazonaws.com']) {
    await (await fetch('http://' + host + ':' + port)).text()
    assert.deepEqual(lastDirectConnection(), sample)
  }

  // 验证 TLS 使用原站点的名称；模拟服务故意拒绝握手，不应重试或跳过证书校验。
  const names: string[] = []
  const secure = tls.createServer({ SNICallback(name, done) {
    names.push(name)
    done(new Error('stop after SNI'))
  } })
  secure.listen(0, '127.0.0.1')
  await once(secure, 'listening')
  t.after(() => { secure.close() })
  const bound = secure.address()
  assert.ok(bound && typeof bound !== 'string')
  await assert.rejects(fetch('https://fetch.invalid:' + bound.port))
  await assert.rejects(httpsRequestText({ url: 'https://agent.invalid:' + bound.port, method: 'GET' }))
  assert.deepEqual(names, ['fetch.invalid', 'agent.invalid'])
})
