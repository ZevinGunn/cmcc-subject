import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'
import { canInspectActivityEgress } from '../../shared/activityEgress.js'
import admin from '../routes/admin.js'
import { publicIPv4 } from '../services/publicIPv4.js'
import { createActivityEgress } from '../services/activityEgress.js'

test('只接受公网 IPv4 的纯文本回显', () => {
  assert.ok(publicIPv4('8.8.8.8'))
  for (const value of ['::1', '0.0.0.0', '10.2.3.4', '127.0.0.1', '100.64.0.3', '172.16.0.1', '192.168.0.1',
    '169.254.0.1', '198.18.0.1', '198.19.1.1', '192.0.2.1', '203.0.113.5', '224.0.0.1', '<b>8.8.8.8</b>']) {
    assert.equal(publicIPv4(value), false)
  }
})

test('同一时间合并公网探测，连接样本实时重读且仅输出允许的字段', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'activity-egress-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = (name: string, value: unknown) => writeFile(path.join(directory, name + '.json'), JSON.stringify(value))
  let now = Date.parse('2026-12-30T00:00:00Z')
  let reads = 0
  const route = { device: 'en0', localAddress: '192.168.1.2' }
  const read = createActivityEgress(async () => ({ ...route }), async local => {
    reads++
    if (local !== '192.168.1.2') throw new Error('offline')
    return '8.8.8.8'
  }, directory, () => now)
  const rows = await Promise.all(Array.from({ length: 10 }, () => read()))
  assert.equal(reads, 1)
  assert.equal(rows[0].connections.length, 0)
  assert.equal(rows[0].publicAddress, '8.8.8.8')
  const sample = { ...route, localPort: 1234, remoteAddress: '192.0.2.5', connectedAt: new Date(now).toISOString() }
  await file('modules', { ...sample, service: 'app', token: 'hidden', headers: ['hidden'] })
  await file('activities', { ...sample, device: 'utun5' })
  await file('workspace', { ...sample, localPort: 99999 })
  await writeFile(path.join(directory, 'app.json'), '{')
  assert.deepEqual((await read()).connections, [{ ...sample, service: 'modules' }])
  assert.equal(reads, 1)
  route.localAddress = '192.168.1.3'
  now += 30_000
  const other = await read()
  assert.equal(reads, 2)
  assert.equal(other.publicAddress, null)
  assert.equal(other.localAddress, route.localAddress)
  assert.equal(other.connections[0].localAddress, sample.localAddress)
  const down = createActivityEgress(async () => { throw new Error('no device') },
    async () => { reads++; return '8.8.8.8' }, directory)
  const missing = await down()
  assert.equal(reads, 2)
  assert.equal(missing.device, null)
  assert.equal(missing.publicAddress, null)
})

test('仅本地超级管理员可见，未登录和门户均不得探测或缓存出口', async t => {
  assert.ok(canInspectActivityEgress({ id: 'local', role: 'super_admin' }))
  for (const id of ['', undefined, 'portal:test']) assert.ok(!canInspectActivityEgress({ id, role: 'super_admin' }))
  assert.ok(!canInspectActivityEgress({ id: 'local', role: 'admin' }))
  const previous = process.env.ADMIN_KEY
  process.env.ADMIN_KEY = 'synthetic-test-key'
  t.after(() => {
    if (previous === undefined) delete process.env.ADMIN_KEY
    else process.env.ADMIN_KEY = previous
  })
  const server = express().use('/api/admin', admin).listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  for (const portal of [false, true]) {
    const res = await fetch('http://127.0.0.1:' + addr.port + '/api/admin/activity-egress', {
      headers: portal ? { 'x-portal-admin': 'fixture', 'x-portal-admin-secret': process.env.ADMIN_KEY } : {},
    })
    assert.equal(res.status, portal ? 403 : 401)
    assert.match(res.headers.get('cache-control') ?? '', /no-store/)
    assert.equal((await res.json()).data, undefined)
  }
})
