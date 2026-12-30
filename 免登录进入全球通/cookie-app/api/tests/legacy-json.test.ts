import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { legacyPaths, readLegacyStores } from '../scripts/legacyJson.js'

test('启动预检和手动导入沿用各自路径规则，默认位置一致', () => {
  const env = { ACCOUNTS_STORE_PATH: ' folder/a.json ', PUBLIC_LINKS_STORE_PATH: ' ' }
  assert.equal(legacyPaths(env).accountsPath, path.resolve(' folder/a.json '))
  assert.equal(legacyPaths(env, true).accountsPath, path.resolve('folder/a.json'))
  assert.equal(legacyPaths(env).linksPath, path.resolve('data/public-links.json'))
  assert.equal(legacyPaths({}).accountsPath, path.resolve('data/cmcc-accounts.json'))
})

test('V1 账号文件必需，历史专属链接文件可选，读取不写入数据库', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'legacy-json-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const paths = { accountsPath: path.join(dir, 'a.json'), linksPath: path.join(dir, 'b.json') }
  await assert.rejects(readLegacyStores(paths), { code: 'ENOENT' })
  await writeFile(paths.accountsPath, '{"version":2,"accounts":{}}')
  await assert.rejects(readLegacyStores(paths), /Invalid accounts store/)
  const accountsRaw = { version: 1, accounts: { a: { id: 'a', label: 'fixture' } } }
  await writeFile(paths.accountsPath, JSON.stringify(accountsRaw))
  assert.deepEqual(await readLegacyStores(paths), { accountsRaw, linksRaw: null })
  await writeFile(paths.linksPath, '{')
  assert.equal((await readLegacyStores(paths)).linksRaw, null)
  const linksRaw = { version: 1, links: { b: { id: 'b', accountIds: ['a'] } } }
  await writeFile(paths.linksPath, JSON.stringify(linksRaw))
  assert.deepEqual(await readLegacyStores(paths), { accountsRaw, linksRaw })
})
