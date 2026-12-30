import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { getPublicLinkPushConfig as get, setPublicLinkPushConfig as set } from '../services/publicLinkPushStore.js'

async function fixture(t: import('node:test').TestContext) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'link-push-'))
  const previous = process.env.PUBLIC_LINK_PUSH_STORE_PATH
  t.after(async () => {
    if (previous === undefined) delete process.env.PUBLIC_LINK_PUSH_STORE_PATH
    else process.env.PUBLIC_LINK_PUSH_STORE_PATH = previous
    await fs.rm(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'links.json')
  process.env.PUBLIC_LINK_PUSH_STORE_PATH = file
  return file
}

test('冷缓存同时更新多个链接及同一链接不同设置时保留全部字段', async t => {
  const file = await fixture(t)
  await Promise.all([
    set({ linkId: 'one', notifyLogin: false }),
    set({ linkId: 'two', redirectNote: 'second' }),
    set({ linkId: 'one', redirectNote: 'first' }),
  ])
  const { version, items } = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(version, 1)
  assert.equal(items.one?.notifyLogin, false)
  assert.equal(items.one?.redirectNote, 'first')
  assert.equal(items.two?.redirectNote, 'second')
  assert.equal((await get('one')).notifyLogin, false)
})

test('写入失败不污染缓存、旧文件或下次写入，清除临时文件', async t => {
  const file = await fixture(t)
  await set({ linkId: 'a', redirectNote: 'before' })
  const previous = await fs.readFile(file, 'utf8')
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('rename failed') })
  await assert.rejects(set({ linkId: 'a', redirectNote: 'lost' }), /rename failed/)
  rename.mock.restore()
  assert.equal(await fs.readFile(file, 'utf8'), previous)
  assert.equal((await get('a')).redirectNote, 'before')
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['links.json'])
  const result = await set({ linkId: 'a', notifyLogin: false })
  result.redirectNote = 'changed outside'
  assert.equal((await get('a')).redirectNote, 'before')
  assert.equal((await get('a')).notifyLogin, false)
})

test('损坏的原文件不能静默重建，变更目录后缓存隔离', async t => {
  const file = await fixture(t)
  await fs.writeFile(file, '{')
  await assert.rejects(set({ linkId: 'a', notifyLogin: false }), SyntaxError)
  assert.equal(await fs.readFile(file, 'utf8'), '{')
  const other = file + '.other'
  process.env.PUBLIC_LINK_PUSH_STORE_PATH = other
  await set({ linkId: 'a', notifyLogin: false })
  process.env.PUBLIC_LINK_PUSH_STORE_PATH = file
  await fs.writeFile(file, '{"version":1,"items":{"a":{"notifyLogin":true}}}')
  assert.equal((await get('a')).notifyLogin, true)
})

test('慢读取不会覆盖已完成的更新，队列保留发起时的文件路径', async t => {
  const file = await fixture(t)
  await fs.writeFile(file, '{"version":1,"items":{"a":{"notifyLogin":true}}}')
  let resume!: () => void
  const pause = new Promise<void>(resolve => { resume = resolve })
  const read = t.mock.method(fs, 'readFile', async () => {
    await pause
    return '{"version":1,"items":{"a":{"notifyLogin":true}}}'
  })
  const pending = get('a')
  read.mock.restore()
  const save = set({ linkId: 'a', notifyLogin: false })
  process.env.PUBLIC_LINK_PUSH_STORE_PATH = file + '.other'
  await save
  process.env.PUBLIC_LINK_PUSH_STORE_PATH = file
  resume()
  await pending
  assert.equal((await get('a')).notifyLogin, false)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).items.a.notifyLogin, false)
})
