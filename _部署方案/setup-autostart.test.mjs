import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateSave, launchAgent } from './setup-autostart.mjs'

const service = (name, status = 'online', cwd = '/project') => ({ name, status, pm_cwd: cwd, pm_exec_path: '/node/server.js' })
test('禁止用缺失服务、错误目录或空清单覆盖快照', () => {
  assert.throws(() => validateSave([service('tunnel')], []), /为空/)
  assert.throws(() => validateSave([service('tunnel')], [service('api')]), /尚未恢复/)
  assert.throws(() => validateSave([service('api')], [service('api', 'online', '/other')]), /尚未恢复/)
  assert.throws(() => validateSave([service('api')], [service('api', 'errored')]), /未在线/)
  assert.throws(() => validateSave([service('api'), service('api')], [service('api')]), /尚未恢复/)
  assert.doesNotThrow(() => validateSave([service('api')], [service('api'), service('tunnel')]))
  assert.doesNotThrow(() => validateSave([service('paused', 'stopped')], [service('paused', 'stopped')]))
})
test('LaunchAgent 使用绝对路径与参数数组，单次恢复不循环重启', () => {
  const plist = launchAgent('/runtime/node', '/runtime/pm2', '/Users/A & B', '/Users/A & B/.pm2')
  assert.match(plist, /<string>com.PM2<\/string>/)
  assert.match(plist, /<string>\/runtime\/node<\/string><string>\/runtime\/pm2<\/string><string>resurrect<\/string>/)
  assert.match(plist, /<key>KeepAlive<\/key><false\/>/)
  assert.match(plist, /\/Users\/A &amp; B/)
  assert.ok(!plist.includes('/bin/sh'))
})
