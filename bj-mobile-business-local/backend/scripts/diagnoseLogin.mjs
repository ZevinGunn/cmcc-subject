// Interactive login-only check. Credentials stay in memory and are not echoed.
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { CookieJar } from 'tough-cookie'
import { checkBjNumber, exchangePortalToken, getCaptcha, loadSmsToken, prepareLoginPage, sendLoginSms, touchLogin, verifyCaptcha } from '../src/services/loginClient.js'
import { getOnlineUserInfo, initPortalKey } from '../src/services/portalClient.js'
import { closeAllPortalBrowsers } from '../src/services/wafClient.js'

const phone = process.argv[2] || ''
if (!/^1\d{10}$/.test(phone) || !process.stdin.isTTY) {
  console.error('用法：在交互式终端执行 node scripts/diagnoseLogin.mjs <测试手机号>')
  process.exit(1)
}
const session = { id: randomUUID(), jar: new CookieJar(), replayVersion: 0 }
const silentOutput = new Writable({ write(_chunk, _encoding, callback) { callback() } })
const input = createInterface({ input: process.stdin, output: silentOutput, terminal: true })

function requireStep(stage, result) {
  const sso = result.raw?.touchLogin
  console.log(JSON.stringify({ stage, ok: Boolean(result.ok), message: result.message || '', errorCode: result.errorCode || '', ...(sso ? { httpStatus: sso.status, contentType: sso.contentType, bodyLength: sso.bodyLength, bodyEmpty: sso.bodyEmpty, bodyReadError: sso.bodyReadError } : {}) }))
  if (!result.ok) throw new Error(`${stage} 未通过`)
}

try {
  requireStep('prepare', await prepareLoginPage(session))
  requireStep('checkNumber', await checkBjNumber(session, phone))
  const captcha = await getCaptcha(session)
  requireStep('captcha', captcha)
  const directory = await mkdtemp(join(tmpdir(), 'bmcc-login-diagnostic-'))
  const imagePath = join(directory, 'captcha.png')
  await writeFile(imagePath, Buffer.from(captcha.data.image.split(',')[1], 'base64'), { mode: 0o600 })
  console.log(JSON.stringify({ stage: 'awaitCaptcha', imagePath }))
  const captchaCode = (await input.question('')).trim()
  requireStep('verifyCaptcha', await verifyCaptcha(session, captchaCode))
  requireStep('loadSmsToken', await loadSmsToken(session, phone))
  requireStep('sendSms', await sendLoginSms(session, { phone, captcha: captchaCode }))
  console.log(JSON.stringify({ stage: 'awaitSms', message: '请提供本次新收到的短信验证码；测试止于登录及用户信息查询。' }))
  const code = (await input.question('')).trim()
  if (!/^\d{6}$/.test(code)) throw new Error('短信验证码应为 6 位数字')
  requireStep('touchLogin', await touchLogin(session, { phone, code }))
  requireStep('exchangePortalToken', await exchangePortalToken(session))
  requireStep('initPortalKey', await initPortalKey(session))
  const user = await getOnlineUserInfo(session)
  requireStep('getOnlineUserInfo', user)
  const matches = String(user.data?.mobile || '') === phone
  console.log(JSON.stringify({ stage: 'complete', hasAccessToken: Boolean(session.accessToken), hasPortalKey: Boolean(session.portalKey), phoneMatches: matches }))
  if (!matches) throw new Error('上游返回号码与测试号码不一致')
} catch (error) {
  console.error(JSON.stringify({ stage: 'stopped', message: error.message }))
  process.exitCode = 1
} finally {
  input.close()
  await closeAllPortalBrowsers()
}
