import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicJson, initialConfig, readJson } from './store.mjs';

function matchingEntry(har, pathname, origin) {
  return [...(har.log?.entries || [])].reverse().find(entry => {
    try {
      const url = new URL(entry.request.url);
      return url.pathname === pathname && (!origin || url.origin === origin) && entry.response?.status === 200;
    } catch { return false; }
  });
}
export function hepingLoginFromHar(har) {
  const entry = matchingEntry(har, '/api/auth/login', 'https://0530.pro');
  let credentials;
  try { credentials = JSON.parse(entry?.request.postData?.text); }
  catch { throw new Error('HAR 中未找到和平精英登录参数'); }
  if (entry.request.method !== 'POST' || typeof credentials?.username !== 'string' || !credentials.username.trim() || credentials.username.length > 256
    || typeof credentials.password !== 'string' || !credentials.password || credentials.password.length > 4096) throw new Error('HAR 中的和平精英登录参数格式不正确');
  return { username: credentials.username, password: credentials.password };
}
export function queryTokenFromHar(har, pathname, header, origin) {
  const entry = matchingEntry(har, pathname, origin);
  const token = entry?.request.headers.find(h => h.name.toLowerCase() === header)?.value?.replace(/^Bearer\s+/i, '');
  if (typeof token !== 'string' || !token || token.length > 4096 || /\s/.test(token)) throw new Error('HAR 中未找到有效的指定查询凭据');
  return token;
}
async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const runtimeDir = process.env.MANAGER_RUNTIME_DIR ? path.resolve(root, 'project-manager', process.env.MANAGER_RUNTIME_DIR) : path.join(root, 'project-manager/runtime');
  const file = path.join(runtimeDir, 'notifications/config.json');
  const config = await readJson(file, null) || await initialConfig(root);
  let hasImport = false;
  for (const [flag, field, pathname, header, origin] of [
    ['--heping', 'hepingToken', '/api/submitter/my-points', 'authorization', 'https://0530.pro'],
    ['--rights', 'rightsToken', '/ticket/product/getProductList', 'token'],
    ['--heping-login', 'hepingLogin'],
  ]) {
    const at = process.argv.indexOf(flag); if (at === -1) continue;
    if (!process.argv[at + 1] || process.argv[at + 1].startsWith('--')) throw new Error('请在导入选项后指定 HAR 文件路径');
    let har;
    try { har = JSON.parse(await readFile(process.argv[at + 1], 'utf8')); }
    catch { throw new Error('HAR 文件不可读或格式不正确'); }
    config.sources[field] = flag === '--heping-login' ? hepingLoginFromHar(har) : queryTokenFromHar(har, pathname, header, origin);
    hasImport = true;
  }
  if (!hasImport) throw new Error('请指定 --heping、--heping-login 或 --rights 导入选项');
  config.revision++;
  await atomicJson(file, config);
  console.log('已导入查询或登录凭据；仅保存在本机受保护的运行目录，重启管理台后生效。');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
