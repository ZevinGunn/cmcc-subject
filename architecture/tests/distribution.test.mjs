import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import ts from 'typescript'

const app = new URL('../../免登录进入全球通/cookie-app/', import.meta.url)
const tool = new URL('../../wed-puzzle-toolbox/api/protocol/', import.meta.url)
const read = url => readFileSync(url, 'utf8').replaceAll('\r\n', '\n').trimEnd()

// 独立工具可脱离面板安装。这里只解析静态源码，断言失败时不输出源码或字面量。
const printer = ts.createPrinter({ removeComments: true })
const printed = node => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile())

function parse(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  assert.equal(ast.parseDiagnostics.length, 0, file + ' 语法错误')
  const functions = new Map()
  const statements = []
  for (const node of ast.statements) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      assert.ok(!functions.has(node.name.text), file + ' 有同名函数声明')
      functions.set(node.name.text, node.getText(ast))
    } else statements.push(node)
  }
  return { functions, statements }
}

// 逐项消费已登记声明。任何一侧缺失、重复、改名都会让例外失效。
function take(nodes, matches, name) {
  const found = nodes.filter(matches)
  assert.equal(found.length, 1, name + ' 需要复核分发差异')
  return nodes.splice(nodes.indexOf(found[0]), 1)[0]
}

function panelImport(nodes, path, names, typeOnly = false) {
  take(nodes, node => {
    if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== path || node.attributes) return false
    const clause = node.importClause
    const bindings = clause?.namedBindings
    return bindings && ts.isNamedImports(bindings) && !clause.name && clause.isTypeOnly === typeOnly
      && bindings.elements.every(item => !item.propertyName && !item.isTypeOnly)
      && isDeepStrictEqual(bindings.elements.map(item => item.name.text).sort(), [...names].sort())
  }, names.join('、'))
}

function exportedType(nodes, name) {
  const node = take(nodes, n => ts.isTypeAliasDeclaration(n) && n.name.text === name, name)
  assert.ok(!node.typeParameters && node.modifiers?.length === 1
    && node.modifiers[0].kind === ts.SyntaxKind.ExportKeyword, name + ' 导出契约变化')
  return node.type
}

function fields(node) {
  assert.ok(ts.isTypeLiteralNode(node), '分发契约应为对象类型')
  return [...node.members]
}

function same(file, original, copy) {
  // 只比较，不把声明正文或字面量交给断言的 diff 输出。
  assert.ok(original.length === copy.length && original.every((node, i) => printed(node) === printed(copy[i])),
    file + ' 存在未登记的顶层声明或顺序差异')
}

function errorClass(nodes, name, parameters) {
  const node = take(nodes, n => ts.isClassDeclaration(n) && n.name?.text === name, name)
  const ctor = node.members[0]
  const base = node.heritageClauses?.[0]
  assert.ok(node.modifiers?.length === 1 && node.modifiers[0].kind === ts.SyntaxKind.ExportKeyword
    && node.heritageClauses?.length === 1 && base.token === ts.SyntaxKind.ExtendsKeyword
    && base.types.length === 1 && ts.isIdentifier(base.types[0].expression) && base.types[0].expression.text === 'Error'
    && node.members.length === 1 && ts.isConstructorDeclaration(ctor) && !ctor.modifiers && ctor.body
    && isDeepStrictEqual(ctor.parameters.map(printed), parameters),
    name + ' 需复核公开错误接口')
}

function compareStatements(file, panel, standalone, planner) {
  if (file === 'cmcc10086.ts') {
    // 面板能区分首页失败类型，两个响应多一个可选错误码。其余字段必须同步。
    panelImport(panel, './homeCheck.js', ['homeFailure'])
    for (const name of ['ActivateResult', 'RefreshResult']) {
      const common = fields(exportedType(panel, name))
      take(common, n => ts.isPropertySignature(n) && n.name.text === 'errorCode' && n.questionToken
        && !n.modifiers && n.type?.kind === ts.SyntaxKind.StringKeyword, name + '.errorCode')
      same(name, common, fields(exportedType(standalone, name)))
    }
  }
  if (file === 'wedRecharge.ts') {
    // 工具可单独安装，内联面板的共享图片字段。展开类型后连同私有字段逐个核对。
    panelImport(panel, '../../shared/wedPuzzlePlanner.js', ['PuzzlePicture'], true)
    const picture = exportedType(panel, 'WedRechargePictureInfo')
    assert.ok(ts.isIntersectionTypeNode(picture) && picture.types.length === 2
      && ts.isTypeReferenceNode(picture.types[0]) && picture.types[0].typeName.text === 'PuzzlePicture'
      && !picture.types[0].typeArguments, '图片字段来源变化')
    const shared = exportedType(parse('wedPuzzlePlanner.ts', planner).statements, 'PuzzlePicture')
    same('WedRechargePictureInfo', [...fields(shared), ...fields(picture.types[1])],
      fields(exportedType(standalone, 'WedRechargePictureInfo')))

    // 面板按登录过期和权限分类，工具以通用业务错误返回上游错误码。
    panelImport(panel, './credentialMaintenance.js', ['permissionDenied', 'safeFailure'])
    errorClass(panel, 'WedAuthenticationExpired', [])
    errorClass(standalone, 'WedBusinessError', ['readonly code: string', 'message: string'])
  }
  same(file, panel, standalone)
}

function compare(file, original, copy, variants, appOnly = [], planner) {
  const { functions: source, statements: panel } = parse(file, original)
  const { functions: current, statements: standalone } = parse(file, copy)
  compareStatements(file, panel, standalone, planner)
  assert.ok(current.size, file + ' 没有可比函数')
  const omitted = [...source.keys()].filter(name => !current.has(name))
  assert.ok(isDeepStrictEqual(omitted.sort(), [...appOnly].sort()), file + ' 需要复核独立工具的导出范围')
  const added = [...current.keys()].filter(name => !source.has(name))
  assert.ok(added.length === 0, file + ' 存在未登记的独立函数或来源缺失')
  const changed = []
  for (const [name, code] of current) {
    if (source.get(name) !== code) changed.push(name)
  }
  // 只允许保留两边都存在且已经登记的语义差异。
  assert.ok(isDeepStrictEqual(changed.sort(), [...variants].sort()), file + ' 需要复核分发差异')
}

test('未登记的单边修改、删除源实现和过期差异都会失败', () => {
  const a = 'function read(){return 1}'
  const b = 'function read(){return 2}'
  compare('a.ts', a, b, ['read'])
  assert.throws(() => compare('a.ts', a, b+'\n'+a, []), /同名函数声明/)
  assert.throws(() => compare('a.ts', a, b, []))
  assert.throws(() => compare('a.ts', '', b, []))
  assert.throws(() => compare('a.ts', '', b, ['read']))
  assert.throws(() => compare('a.ts', a+'\nfunction extra(){}', a, []))
  assert.throws(() => compare('a.ts', a, a, ['read']))
})

test('导入、常量、类型、类、匿名函数和执行顺序都受保护，报错不回显源码', () => {
  const common = 'function read(){}\n'
  for (const statement of [
    'import "fixture-private"', 'const value="fixture-private"', 'type T="fixture-private"',
    'class Example { field="fixture-private" }', 'export default function(){ return "fixture-private" }',
    'export * from "fixture-private"', 'void "fixture-private"',
  ]) {
    compare('a.ts', common + statement, common + statement, [])
    assert.throws(() => compare('a.ts', common + statement, common, []),
      error => /顶层声明/.test(error.message) && !error.message.includes('fixture-private'))
  }
  compare('a.ts', common + 'const x=1', common + '/* note */ const x = 1;', [])
  assert.throws(() => compare('a.ts', common + 'one(); two()', common + 'two(); one()', []))
  assert.throws(() => compare('a.ts', common + 'const x=1', common + 'const x=2', []))
})

test('面板专用字段的增删和类型变化可检出，其余字段允许同步演进', () => {
  const build = extra => 'function read(){}\n' + ['ActivateResult', 'RefreshResult']
    .map(name => 'export type ' + name + ' = { shared: number; ' + extra + ' }').join('\n')
  const appImport = "import { homeFailure } from './homeCheck.js'\n"
  const panel = appImport + build('errorCode?:string')
  const standalone = build('')
  const check = (a, b) => compare('cmcc10086.ts', a, b, [])
  check(panel, standalone)
  check(panel.replaceAll('number','boolean'), standalone.replaceAll('number','boolean'))
  assert.throws(() => check(panel.replace('number','boolean'), standalone))
  assert.throws(() => check(panel.replace('errorCode?', 'errorCode'), standalone))
  assert.throws(() => check(appImport + standalone, standalone))
  assert.throws(() => check(panel, build('errorCode?:string')))
  assert.throws(() => check(panel.replace('homeCheck', 'other'), standalone))
})

test('内联图片类型与共享定义同步，失效的类、导入和字段例外会报错', () => {
  const panel = [
    "import type { PuzzlePicture } from '../../shared/wedPuzzlePlanner.js'",
    "import { permissionDenied, safeFailure } from './credentialMaintenance.js'",
    'export type WedRechargePictureInfo = PuzzlePicture & { detail: number }',
    'export class WedAuthenticationExpired extends Error { constructor() { super() } }',
  ].join('\n')
  const standalone = [
    'export type WedRechargePictureInfo = { field: string; detail: number }',
    'export class WedBusinessError extends Error { constructor(readonly code:string, message:string) { super() } }',
  ].join('\n')
  const shared = 'export type PuzzlePicture = { field: string }'
  const check = (a, b, planner = shared) => compareStatements('wedRecharge.ts',
    parse('a.ts', a).statements, parse('b.ts', b).statements, planner)
  check(panel, standalone)
  check(panel, standalone.replace('field:', 'next:'), shared.replace('field:', 'next:'))
  assert.throws(() => check(panel, standalone, shared.replace('string', 'number')))
  assert.throws(() => check(panel, standalone.replace('detail', 'other')))
  assert.throws(() => check(panel, standalone.replace('WedBusinessError', 'Other')))
  assert.throws(() => check(panel, standalone.replace('extends Error', 'extends Other')))
  assert.throws(() => check(panel, standalone.replace('readonly code', 'code')))
  assert.throws(() => check(panel.replace('safeFailure', 'permissionDenied'), standalone))
})

test('面板与独立工具的分发契约', {
  skip: existsSync(new URL('.git', app)) ? false : '仅检出根仓，完整检查需同时检出面板',
}, () => {
  const source = file => read(new URL('api/services/' + file, app))
  for (const file of ['cookieUtils.ts', 'cmccLoginParams.ts', 'cmccRiskToken.ts', 'cmccSessionBridge.ts']) {
    assert.ok(source(file) === read(new URL(file,tool)), file + ' 与面板来源不一致')
  }
  // 静态资源目录、会话更新和业务失败契约随各自的分发端维护。网络适配器完全独立。
  for (const [file, variants, appOnly] of [
    ['cmccCrypto.ts', ['loadCryptoContext']],
    ['cmcc10086.ts', ['cmccRefreshCookieByHome', 'cmccActivateFareBalance']],
    ['wedRecharge.ts', ['ensureSuccess', 'postJson'], ['wedRechargeQueryCouponPrizes']],
  ]) compare(file, source(file), read(new URL(file,tool)), variants, appOnly,
    file === 'wedRecharge.ts' ? read(new URL('shared/wedPuzzlePlanner.ts', app)) : undefined)
})
