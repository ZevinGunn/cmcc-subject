import assert from 'node:assert/strict'
import test from 'node:test'
import { extractXdrReceive, updateXdrCache } from '../lib/xdrPrize'

test('星动日缓存仅更新指定账号，不改变旧记录和其他账号', () => {
  const previous = { one: { prodList: [3], updatedAt: 'old' }, two: { prodList: [4] } }
  const parsed = extractXdrReceive({ data: { prodList: ['9', 0, 'invalid'], enjoycollectabletimes: 0 } })
  assert.ok(parsed)
  const next = updateXdrCache(previous, 'one', parsed)
  assert.equal(next.two, previous.two)
  assert.deepEqual(previous.one, { prodList: [3], updatedAt: 'old' })
  assert.deepEqual(next.one.prodList, [9])
  assert.equal(next.one.enjoycollectabletimes, 0)
  assert.ok(Number.isFinite(Date.parse(next.one.updatedAt)))
  assert.equal(extractXdrReceive({ data: null }), null)
})
