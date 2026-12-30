import assert from 'node:assert/strict'
import test from 'node:test'
import { copyText, copyWithTextarea } from '../lib/clipboard'

test('兼容复制在选中失败、复制抛错和返回失败后都清理临时节点', async () => {
  const env = globalThis as unknown as Record<string, unknown>
  const names = ['document', 'navigator', 'window']
  const original = names.map(name => Object.getOwnPropertyDescriptor(env, name))
  const install = (name: string, value: unknown) => Object.defineProperty(env, name, { configurable: true, value })
  let attached = 0
  const removed: string[] = []
  let step = 'select'
  const fail = (at: string) => { if (step === at) throw new Error(at) }
  try {
    install('navigator', {})
    install('window', { isSecureContext: false })
    install('document', {
      createElement: () => ({
        value: '', style: {}, focus: () => fail('focus'), select: () => fail('select'),
        remove() { removed.push(this.value); attached-- },
      }),
      body: { appendChild() { attached++ } },
      execCommand: () => { fail('copy'); return false },
    })
    for (step of ['focus', 'select', 'copy']) {
      assert.throws(() => copyWithTextarea('fixture', true), new RegExp(step))
      assert.equal(attached, 0)
    }
    step = 'denied'
    await assert.rejects(copyText('fixture', 'confirmed'), /复制失败/)
    await copyText('fixture')
    assert.equal(attached, 0)
    install('window', { isSecureContext: true })
    install('navigator', { clipboard: { writeText: async () => { throw new Error('denied') } } })
    await assert.rejects(copyText('fixture'), /denied/)
    assert.equal(attached, 0)
    assert.deepEqual(removed, ['', '', '', '', ''])
  } finally {
    names.forEach((name, i) => {
      if (original[i]) Object.defineProperty(env, name, original[i])
      else delete env[name]
    })
  }
})
