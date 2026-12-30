import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { protocolFile, StarbucksClient, type StarbucksProtocolConfig } from '../services/starbucksProtocol.js'

const documentMode = process.argv[2] === '--document'
const source = process.argv[documentMode ? 3 : 2]
if (!source) throw new Error('用法：npm run starbucks:configure -- --document /绝对路径/复刻笔记.md')
const target = protocolFile()
let config: StarbucksProtocolConfig
if (documentMode) {
  const text = fs.readFileSync(source, 'utf8')
  const field = (name: string) => {
    const literal = text.match(new RegExp('"' + name + '"\\s*:\\s*"([^"\\r\\n]+)"'))?.[1]
    if (!literal) throw new Error('文档缺少字段 ' + name)
    return literal
  }
  if (!/版本\s+10\.32\.0\b/.test(text)) throw new Error('文档版本与当前实现不一致')
  if (!fs.existsSync(target)) throw new Error('缺少本机私有 RSA 配置，请先提供协议密钥配置')
  const previous = JSON.parse(fs.readFileSync(target, 'utf8')) as StarbucksProtocolConfig
  config = {
    APP_VERSION: '10.32.0', CHANNEL: '02103200', SIGNATURE_VERSION: 1,
    AES_KEY_STR: field('transport_key'), AES_IV_STR: field('transport_iv'),
    LOGIN_AES_KEY: field('login_key'), LOGIN_AES_IV: field('login_iv'), RSA: previous.RSA,
    DEVICE: { os_name: 'Android', language: 'zh', timezone: 'Asia/Shanghai', id: previous.DEVICE?.id || crypto.randomBytes(16).toString('hex'), app_version: '10.32.0' },
  }
  const client = new StarbucksClient(config)
  const plain = '{"cellPhone":"test-phone","pin":"0000"}'
  if (client.encrypt(plain) !== 'Xe7B5LOYV/MDGzU79NnwRH2n7/Pzz8IG28eWPu4NR+lz7Q98gh1EEPJ8FjCf0Gya'
    || crypto.createHash('sha256').update(client.sign('0123456789ABCDEFGHIJKLMNOPQRSTUV', '/app-bff-api/sms/send', '', plain)).digest('hex') !== 'c867ba5717ed470bc297e5cfb99c650a56f0816b54d7b22f72a7602a844928de') throw new Error('文档加密或签名向量不匹配，未覆盖配置')
} else {
  throw new Error('旧脚本不再用于短信登录配置，请使用 --document 导入复刻笔记')
}
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
if (fs.existsSync(target)) {
  const backups = path.join(os.homedir(), '.cache/cmcc-clients/config-backups')
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 })
  const backup = path.join(backups, 'starbucks-document-' + Date.now() + '.json')
  fs.copyFileSync(target, backup); fs.chmodSync(backup, 0o600)
}
const temporary = target + '.' + crypto.randomUUID()
try { fs.writeFileSync(temporary, JSON.stringify(config), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, target) }
finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
console.log('文档协议已导入，加密与签名向量通过，私有密钥未输出。')
