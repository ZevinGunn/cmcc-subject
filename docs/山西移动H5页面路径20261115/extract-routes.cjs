/* 仅解析语法树，不加载或执行待分析脚本。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const acorn = require(process.env.SHANXI_ACORN_MODULE || 'acorn');

const inputDir = process.argv[2];
const outputDir = process.argv[3];
if (!inputDir || !outputDir) throw new Error('用法：node extract-routes.cjs 输入目录 输出目录');
const sources = [
  { file: '山西移动h5脚本存档.js', app: '活动任务 H5', base: 'https://wap.sx.10086.cn/h/actask/index.html' },
  { file: '山西移动h5新版.js', app: '主站业务 H5', base: 'https://wap.sx.10086.cn/h/index.html' },
];
const rows = [], supplemental = [], manifest = [], unresolved = [];
const props = n => Object.fromEntries((n?.properties || []).filter(p => p.type === 'Property').map(p => [p.key.name ?? p.key.value, p.value]));
const str = n => n?.type === 'Literal' && typeof n.value === 'string' ? n.value : '';
const memberName = n => n?.type === 'MemberExpression' ? (n.computed ? str(n.property) : n.property.name) : '';
function walk(n, fn, ancestors = []) {
  if (!n || typeof n !== 'object') return;
  if (n.type) fn(n, ancestors);
  const parents = n.type ? [...ancestors, n] : ancestors;
  for (const [key, value] of Object.entries(n)) {
    if (key === 'loc') continue;
    if (Array.isArray(value)) value.forEach(v => walk(v, fn, parents));
    else if (value && typeof value === 'object') walk(value, fn, parents);
  }
}
const location = n => `L${n.loc.start.line}:C${n.loc.start.column + 1}`;
const joinRoute = (parent, child) => child.startsWith('/') ? child : `${parent.replace(/\/$/, '')}/${child}`;

for (const source of sources) {
  const input = path.join(inputDir, source.file), bytes = fs.readFileSync(input), code = bytes.toString('utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest', locations: true });
  const routeRoots = [], menu = new Map(), literals = [], navCalls = [];
  let rawRouteCount = 0;
  walk(ast, (n, parents) => {
    if (n.type === 'AssignmentExpression' && memberName(n.left) === '__uniRoutes') routeRoots.push(n.right);
    if (n.type === 'ObjectExpression') {
      const p = props(n);
      if (p.routes?.type === 'ArrayExpression') routeRoots.push(p.routes);
      const routePath = str(p.path), name = str(p.name);
      if (routePath && name && !p.component && !p.children && !p.redirect) {
        const old = menu.get(routePath) || [];
        old.push({ name, linkType: str(p.link_type), location: location(n) }); menu.set(routePath, old);
      }
      if (p.path && (p.component || p.redirect || p.children)) rawRouteCount++;
    }
    if (n.type === 'Literal' && typeof n.value === 'string') literals.push({ value: n.value, node: n, parents });
    if (n.type === 'CallExpression' && ['push', 'replace', 'navigateTo', 'redirectTo', 'reLaunch', 'switchTab'].includes(memberName(n.callee))) {
      const arg = n.arguments[0], p = props(arg), value = str(arg) || str(p.path) || str(p.url);
      const receiver = code.slice(n.callee.start, n.callee.end);
      // 普通 Array.push 不算导航；仅保留路由或 uni 导航调用。
      if (/router|navigateTo|redirectTo|reLaunch|switchTab/.test(receiver)) {
        if (value) navCalls.push({ value, node: arg, kind: '导航调用' });
        else if (arg) unresolved.push({ source: source.file, kind: '动态导航', location: location(n), expression: code.slice(n.start, Math.min(n.end, n.start + 220)) });
      }
    }
  });
  assert.equal(routeRoots.length, 1, `${source.file} 应仅有一个路由根配置`);
  const local = [];
  function addRoutes(array, parent = '') {
    assert.equal(array.type, 'ArrayExpression');
    for (const n of array.elements.filter(Boolean)) {
      const p = props(n), m = props(p.meta), rawPath = str(p.path);
      if (!rawPath && p.path?.type !== 'Literal') throw new Error('遇到动态路由配置，需要人工处理');
      const routePath = joinRoute(parent, rawPath), pagePath = str(m.pagePath);
      const names = menu.get(routePath) || menu.get('/' + pagePath.replace(/^\//, '')) || [];
      const title = str(m.title), businessName = [...new Set(names.map(x => x.name))].join(' / ');
      const technicalName = str(p.name) || str(m.name);
      const paramNames = [...routePath.matchAll(/:([\w]+)/g)].map(x => x[1]);
      const type = routePath.includes('*') ? '通配兜底' : p.redirect ? '重定向' : ['/choose-location', '/open-location'].includes(routePath) ? '框架系统页' : paramNames.length ? '动态参数页' : '页面';
      const note = [];
      if (paramNames.length) note.push(`将路径参数 ${paramNames.join('、')} 替换为实际值`);
      if (type === '通配兜底') note.push('匹配规则，不是实际业务页面，不生成可点击链接');
      if (p.redirect) note.push(`跳转到 ${str(p.redirect) || '动态目标'}`);
      if (!title && !businessName) note.push('未配置中文名称，保留原始技术 name');
      if (routePath === '/pages/communication/flowBag/shop') note.push('用户称“流量翻翻超市”，代码业务 name 为“流量加速超市”');
      const item = { app: source.app, source: source.file, type, title: title || businessName, titleSource: title ? 'meta.title' : businessName ? '业务入口配置 name' : '未配置', technicalName, nameSource: str(p.name) ? 'name' : str(m.name) ? 'meta.name' : '未配置', businessName, linkType: [...new Set(names.map(x => x.linkType).filter(Boolean))].join(' / '), path: routePath, rawPath, url: type === '通配兜底' ? '' : `${source.base}#${routePath}`, redirect: str(p.redirect), params: paramNames.join('、'), location: location(n), nameLocation: names.map(x => x.location).join(' / '), notes: note.join('；') };
      local.push(item);
      const aliases = p.alias?.type === 'ArrayExpression' ? p.alias.elements.map(str) : [str(p.alias)].filter(Boolean);
      for (const alias of aliases) supplemental.push({ ...item, type: '路由别名', path: joinRoute(parent, alias), url: `${source.base}#${joinRoute(parent, alias)}`, notes: `别名，对应主路由 ${routePath}`, location: location(p.alias) });
      if (p.children) addRoutes(p.children, routePath);
    }
  }
  addRoutes(routeRoots[0]);
  assert.equal(local.length, rawRouteCount, '路由对象扫描和根配置遍历结果必须一致');
  const seen = new Set();
  for (const r of local) {
    const key = `${r.path}\0${r.technicalName}\0${r.title}`;
    if (seen.has(key)) throw new Error(`重复配置：${r.path}`);
    seen.add(key); rows.push(r);
  }
  const known = new Set([...local.map(r => r.path), ...supplemental.filter(r => r.source === source.file).map(r => r.path)]);
  const topSegments = new Set(local.map(r => r.path.split('/')[1]).filter(Boolean));
  const referenceMap = new Map();
  function addReference(value, n, kind) {
    if (!value || value.length > 600 || /[{}\n\r]/.test(value)) return;
    let url = '', routePath = value, note = '', type = kind;
    if (/^(?:https?:\/\/|\/\/|\/h\/|index\.html)/.test(value) && /\.html(?:[?#]|$)/.test(value)) {
      url = value.startsWith('//') ? 'https:' + value : new URL(value, source.base).href;
      routePath = new URL(url).hash.slice(1) || new URL(url).pathname;
      // 已在路由主表的无参数目标不另行重复；带查询参数的显式入口保留。
      if (url.startsWith(source.base + '#') && known.has(routePath) && !value.includes('?')) return;
      type = /[?&][^=]+=$/.test(value) ? '待补查询参数的链接' : '显式页面链接';
      if (type === '待补查询参数的链接') note = '原字符串为链接前缀，后续参数由运行时拼接';
      if (value.startsWith('http:')) note += (note ? '；' : '') + '保留原代码 HTTP 协议';
    } else if (value.startsWith('/') && !value.startsWith('//') && topSegments.has(value.split('/')[1])) {
      routePath = value.split(/[?#]/)[0];
      if (known.has(routePath)) return;
      url = `${source.base}#${value}`;
      type = '仅引用未注册';
      note = '脚本中出现该页面路径，但当前路由表未注册，可能依赖其他版本或入口';
    } else return;
    const key = url;
    if (!referenceMap.has(key)) referenceMap.set(key, { app: source.app, source: source.file, type, title: '', titleSource: '未配置', technicalName: '', nameSource: '未配置', businessName: '', linkType: '', path: routePath, url, redirect: '', params: '', location: location(n), notes: note, original: value });
  }
  for (const item of literals) addReference(item.value, item.node, '路径字符串');
  for (const item of navCalls) addReference(item.value, item.node, item.kind);
  supplemental.push(...referenceMap.values());
  manifest.push({ ...source, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), routeCount: local.length, supplementaryCount: supplemental.filter(r => r.source === source.file).length, explicitChineseNames: local.filter(r => r.title).length });
}

assert(rows.some(r => r.path === '/cardArea/broadDetail' && r.title === '高校迎新' && r.technicalName === 'BroadDetail'));
assert(rows.some(r => r.path === '/pages/communication/flowBag/shop' && r.url === 'https://wap.sx.10086.cn/h/actask/index.html#/pages/communication/flowBag/shop'));
assert(rows.every(r => !/\/rest\/|\.(?:png|jpg|js|css)$/.test(r.path)));
const result = { analyzedAt: '2026-11-15', manifest, rows, supplemental, unresolved };
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(outputDir, 'routes.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ manifest, totalRoutes: rows.length, supplementary: supplemental.length, dynamicNavigation: unresolved.length, nonPages: rows.filter(r => r.type !== '页面').map(r => ({ path: r.path, type: r.type })), supplement: supplemental.map(r => ({ path: r.path, type: r.type, source: r.source })) }, null, 2));
