import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadReleaseInfo } from '../services/releaseInfo.js'
import { affectedServices, frontendAssets, verifyRelease, waitForRelease } from '../../scripts/release.mjs'

assert.deepEqual(affectedServices(['deploy/manual_activity_log.py']), { workspace: false, activity: true, modules: true })
assert.deepEqual(affectedServices(['deploy/recharge_logs.py']), { workspace: false, activity: true, modules: true })
assert.deepEqual(affectedServices(['deploy/activity_ledger.py']), { workspace: false, activity: true, modules: true })
assert.deepEqual(affectedServices(['deploy/direct_network.py']), { workspace: true, activity: true, modules: true })
assert.deepEqual(affectedServices(['integrations/lingxi-activities/vendor/static/panel_message.js']), { workspace: false, activity: true, modules: true })
assert.deepEqual(affectedServices(['src/v2/shell.css', 'deploy/modules/test_gateway.py', 'deploy/modules/checkin_bridge_browser.mjs', 'deploy/modules/checkin_bridge_fixture.py']), {workspace:false,activity:false,modules:false})
assert.deepEqual(affectedServices(['integrations/lingxi-workspace/server/main.py', 'deploy/modules/server.py']), {workspace:true,activity:false,modules:true})
assert.deepEqual(affectedServices(['integrations/lingxi-activities/service.py']), {workspace:false,activity:true,modules:false})
// The activity entry point imports Store directly and Engine through weekly_recharge.
for (const file of ['store', 'engine', 'mobile_capture', 'capture_sync', 'task_fields', 'message_text', 'campaign', 'credential_health', 'activity_directory']) {
  assert.deepEqual(affectedServices(['integrations/lingxi-workspace/server/' + file + '.py']),
    { workspace:true, activity:true, modules:false }, file)
}
for (const file of ['campaign_records', 'activity_reports', 'main', 'http_transport']) {
  assert.deepEqual(affectedServices(['integrations/lingxi-workspace/server/' + file + '.py']),
    { workspace:true, activity:false, modules:false }, file)
}
assert.deepEqual(affectedServices(['integrations/lingxi-workspace/tests/test_task_fields.py']),
  { workspace:false, activity:false, modules:false })
assert.deepEqual(affectedServices(undefined), {workspace:true,activity:true,modules:true})

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-app-release-test-'))
const manifest = { id: 'mock-release', revision: 'abcdef123456', builtAt: '2026-10-10T00:00:00.000Z' }
const html = '<script src="/assets/new.js"></script><link href="/assets/new.css" rel="stylesheet">'
try {
  fs.mkdirSync(path.join(directory, 'assets'))
  fs.writeFileSync(path.join(directory, 'assets/new.js'), 'mock-source')
  fs.writeFileSync(path.join(directory, 'assets/new.css'), 'mock-style')
  fs.writeFileSync(path.join(directory, 'index.html'), html)
  assert.deepEqual(frontendAssets(html), ['/assets/new.js', '/assets/new.css'])
  assert.equal(loadReleaseInfo(path.join(directory, 'absent')), null)
  const metadata = path.join(directory, 'version.json')
  fs.writeFileSync(metadata, JSON.stringify(manifest))
  assert.deepEqual(loadReleaseInfo(metadata), manifest)
  fs.writeFileSync(metadata, JSON.stringify({ ...manifest, revision: 'not-a-commit' }))
  assert.equal(loadReleaseInfo(metadata), null)
  for (const scenario of ['success', 'stale-api', 'stale-page', 'missing-asset', 'wrong-asset']) {
    const request = async (input: URL) => {
      if (input.pathname === '/api/health') return Response.json({ data: { status: 'ok', release: scenario === 'stale-api' ? { ...manifest, id: 'old' } : manifest } })
      if (input.pathname === '/public') return new Response(scenario === 'stale-page' ? html.replace('new.js', 'old.js') : html)
      if (scenario === 'missing-asset') return new Response('', { status: 404 })
      if (scenario === 'wrong-asset') return new Response('stale-content')
      return new Response(fs.readFileSync(path.join(directory, input.pathname.slice(1))))
    }
    if (scenario === 'success') await verifyRelease('https://mock.invalid', manifest, directory, request)
    else await assert.rejects(verifyRelease('https://mock.invalid', manifest, directory, request))
  }
  for (const scenario of ['cache-refresh', 'cache-refresh-with-timeout', 'permanent-stale-page', 'unavailable-api', 'permanent-timeout']) {
    let attempts = 0
    const request = async (input: URL) => {
      if (input.pathname === '/api/health') {
        attempts++
        if (scenario === 'permanent-timeout' || scenario === 'cache-refresh-with-timeout' && attempts === 9) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        return scenario === 'unavailable-api' ? new Response('', { status: 503 }) : Response.json({ data: { status: 'ok', release: manifest } })
      }
      if (input.pathname === '/public') return new Response(scenario === 'permanent-stale-page' || attempts <= 10 ? html.replace('new.js', 'old.js') : html)
      return new Response(fs.readFileSync(path.join(directory, input.pathname.slice(1))))
    }
    const verification = waitForRelease('https://mock.invalid', manifest, directory, request, async () => {})
    if (scenario === 'cache-refresh' || scenario === 'cache-refresh-with-timeout') { await verification; assert.equal(attempts, 11) }
    else { await assert.rejects(verification); assert.equal(attempts, scenario === 'permanent-stale-page' ? 48 : 8) }
  }
  console.log('release-unit: version/assets checks and bounded file-cache refresh waiting passed (mock only)')
} finally { fs.rmSync(directory, { recursive: true, force: true }) }
