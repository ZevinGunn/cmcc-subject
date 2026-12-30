import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { homeIPv4Router } from '../routes/homeIPv4.js'

const name = 'home.1008086.xyz'
const mime = 'application/dns-message'
const a = { name, type: 1, TTL: 300, data: '104.21.16.1' }
const reply = () => Response.json({ Status: 0, Answer: [a, a, { ...a, data: '104.21.32.1' },
  { ...a, name: 'other.example' }, { ...a, data: '<not-an-address>' }] })

function query(type = 1, hostname = name) {
  const labels = hostname.split('.').map(label => String.fromCharCode(label.length) + label)
  return Buffer.concat([Buffer.from('f00701000001000000000000', 'hex'),
    Buffer.from(labels.join('')), Buffer.from([0, 0, type, 0, 1])])
}

async function fixture(t: TestContext, resolver: typeof fetch = async () => reply()) {
  const app = express()
  app.use(homeIPv4Router(resolver))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return (path: string, body?: Buffer, host = name, contentType = mime) =>
    new Promise<{ status: number, headers: http.IncomingHttpHeaders, data: Buffer }>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: address.port, path, method: body ? 'POST' : 'GET',
        headers: { host, 'content-type': contentType },
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, data: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end(body)
    })
}

test('下载描述文件只为本站的蜂窝网络启用 DNS，无全局、证书或 VPN 载荷', async t => {
  const request = await fixture(t)
  const res = await request('/home.mobileconfig')
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type']!, /^application\/x-apple-aspen-config/)
  const xml = res.data.toString()
  assert.ok(xml.includes('<key>SupplementalMatchDomains</key><array><string>home.1008086.xyz</string></array>'))
  assert.ok(xml.includes('<string>https://home.1008086.xyz/api/network/home-ipv4/dns-query</string>'))
  assert.ok(xml.includes('<key>ServerAddresses</key><array><string>104.21.16.1</string><string>104.21.32.1</string></array>'))
  assert.match(xml, /InterfaceTypeMatch.*Cellular.*Connect.*\s+.*Disconnect/)
  assert.equal(xml.match(/<key>PayloadType<\/key>/g)?.length, 2)
  assert.ok(xml.includes('<string>com.apple.dnsSettings.managed</string>'))
  assert.equal((await request('/home.mobileconfig', undefined, 'other.example')).status, 404)
})

test('GET 和 POST 只返回有效 A 记录，并发请求合并且不向上游传递客户端参数', async t => {
  const urls: string[] = []
  const request = await fixture(t, async url => {
    urls.push(String(url))
    await new Promise(resolve => setTimeout(resolve, 20))
    return reply()
  })
  const q = query(1, name.toUpperCase())
  const results = await Promise.all([request('/dns-query?dns=' + q.toString('base64url')),
    ...Array.from({ length: 8 }, () => request('/dns-query', q))])
  for (const r of results) {
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-type'], mime)
    assert.equal(r.data.readUInt16BE(0), 0xf007)
    assert.equal(r.data.readUInt16BE(6), 2)
    assert.deepEqual(r.data.subarray(12, q.length), q.subarray(12))
    assert.equal(r.data.subarray(q.length).toString('hex'), 'c00c000100010000001e000468151001c00c000100010000001e000468152001')
  }
  await request('/home.mobileconfig')
  assert.deepEqual(urls, ['https://cloudflare-dns.com/dns-query?name=home.1008086.xyz&type=A'])
})

test('AAAA、SVCB、HTTPS 及携带 EDNS 的请求不会得到 IPv6 地址提示', async t => {
  let calls = 0
  const request = await fixture(t, async () => { calls++; return reply() })
  for (const type of [28, 64, 65]) {
    const q = Buffer.concat([query(type), Buffer.from('00002904d0000000000006000c00020000', 'hex')])
    q.writeUInt16BE(1, 10)
    const { data, status } = await request('/dns-query', q)
    assert.equal(status, 200)
    assert.equal(data[3] & 15, 0)
    assert.equal(data.readUInt32BE(6), 0)
    assert.equal(data.readUInt16BE(10), 1)
    assert.equal(data.subarray(query(type).length).toString('hex'), '00002904d0000000000000')
    assert.deepEqual(data.subarray(12, query(type).length), q.subarray(12, query(type).length))
  }
  assert.equal(calls, 0)
})

test('拒绝外域、子域、错误类型及畸形报文，不能递归查询', async t => {
  let calls = 0
  const request = await fixture(t, async () => { calls++; return reply() })
  for (const q of [query(1, 'home.1008087.xyz'), query(1, 'www.' + name), query(255),
    query().subarray(0, 33), Buffer.concat([query(), Buffer.alloc(1)]),
    ...[2, 5, 7, 9, 11, 12, 33].map(i => { const q = query(); q[i] ^= 0x80; return q })]) {
    assert.equal((await request('/dns-query', q)).status, 400)
  }
  assert.equal((await request('/dns-query?dns=%%%')).status, 400)
  assert.equal((await request('/dns-query', Buffer.alloc(1300))).status, 413)
  assert.equal((await request('/dns-query', query(), name, 'text/plain')).status, 415)
  assert.equal(calls, 0)
})

test('解析服务异常时暂缓重试，不签发空配置', async t => {
  let calls = 0
  const request = await fixture(t, async () => { calls++; return Response.json({ Status: 2 }) })
  assert.equal((await request('/home.mobileconfig')).status, 503)
  assert.equal((await request('/dns-query', query())).status, 503)
  assert.equal(calls, 1)
})

test('仅有本机、私网、链路本地或虚拟网卡地址时不下发配置', async t => {
  const bad = ['127.0.0.1', '192.168.1.1', '169.254.169.254', '198.18.0.2', '10.0.0.1', '100.64.1.1']
  const request = await fixture(t, async () => Response.json({
    Status: 0, Answer: bad.map(data => ({ ...a, data })),
  }))
  assert.equal((await request('/home.mobileconfig')).status, 503)
})
