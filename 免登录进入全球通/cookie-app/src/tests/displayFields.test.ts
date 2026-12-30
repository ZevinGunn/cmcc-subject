import assert from 'node:assert/strict'
import test from 'node:test'
import { formatBeijingDateTime, formatLoginMethod } from '../lib/accountDisplay'
import { readDeepString, readPath } from '../lib/businessFields'

test('本层优先，在同层按指定键顺序取值，保留数字零和布尔值', () => {
  assert.equal(readDeepString({ first: { name: 'child' }, desc: 0 }, ['name', 'desc']), '0')
  assert.equal(readDeepString({ name: 'second', desc: false }, ['desc', 'name']), 'false')
  assert.equal(readPath({ name: { desc: 'nested' } }, ['desc']), '')
})

test('业务查询按返回顺序深度优先搜索，跳过环、空值和缺失字段', () => {
  const array: unknown[] = []
  array.push(array, { label: null }, { item: [{ label: '' }, { label: 'first' }] }, { label: 'second' })
  assert.equal(readDeepString(array, ['label']), 'first')
  assert.equal(readDeepString(array, ['unknown']), '')
})

test('完整时间按北京时间展示，保留空值、异常及方式标签', () => {
  assert.equal(formatBeijingDateTime('2026-12-31T16:30:07Z'), '2027年01月01日 00:30:07')
  assert.equal(formatBeijingDateTime('unknown'), 'unknown')
  assert.equal(formatBeijingDateTime(), '—')
  assert.equal(formatLoginMethod('cmcc_qr'), 'App扫码')
  assert.equal(formatLoginMethod('manual_cookie'), '手动CK')
  assert.equal(formatLoginMethod('yunpan'), '云盘')
  assert.equal(formatLoginMethod(), '验证码')
})
