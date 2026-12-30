import assert from 'node:assert/strict'
import test from 'node:test'
import { globalSignStatus } from '../v2/lib/accountActivity'
import { currentQqtActivitySignState } from '../../api/services/qqtActivityState'

test('全球通按北京自然日和明确枚举展示，不使用成功子串、其他活动或纯更新时间', () => {
  const checked = '2026-12-31T15:59:58Z'
  const now = Date.parse(checked)
  const input = { qqtSignUpdatedAt: checked }
  assert.equal(globalSignStatus(input, now).state, 'unknown')
  assert.equal(globalSignStatus({ ...input, qqtSignStatus: '未成功' }, now).state, 'unknown')
  assert.equal(globalSignStatus({ ...input, qqtSignStatus: 'unsigned' }, now).state, 'unsigned')
  assert.equal(globalSignStatus({ ...input, qqtSignStatus: 'signed', qqtSignState: 'unknown' }, now).state, 'unknown')
  assert.equal(globalSignStatus({ qqtSignState: 'signed' }, now).state, 'unknown')
  const yesterday = { ...input, qqtSignState: 'signed' as const }
  assert.equal(globalSignStatus(yesterday, now).state, 'signed')
  assert.equal(globalSignStatus(yesterday, now + 2000).state, 'unknown')
  assert.equal(globalSignStatus({ ...input, ...{ signStatus: 'signed' } }, now).state, 'unknown')
})

test('全球通只投影明确的业务状态，响应失败保留待确认', () => {
  for (const [status, slot, expected] of [[1, 1, 'signed'], [1, 0, 'unsigned'], [0, 1, 'unknown']] as const) {
    const now = Date.now()
    const qqtSignState = currentQqtActivitySignState({ status, data: { signDates: [{ dayNum: 1, signStatus: slot }] } })
    assert.equal(globalSignStatus({ qqtSignState, qqtSignUpdatedAt: new Date(now).toISOString() }, now).state, expected)
  }
})
