import ts from 'typescript'
import { posix as path } from 'node:path'
import { createHash } from 'node:crypto'

export function scriptInfo(file, source) {
  if (!file.endsWith('.vue')) return parseScript(file,source)
  // 两块脚本是独立的语法单元。保留原始文件行号，即使两块位于同一行。
  const refs = [], functions = [], env = new Set()
  let parseErrors = 0
  for (const block of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const start = block.index + block[0].indexOf('>') + 1
    const offset = source.slice(0,start).split(/\r\n?|\n/).length - 1
    const ext = /\blang\s*=\s*['"][jt]sx['"]/i.test(block[1]) ? '.tsx' : '.ts'
    const info = parseScript(file + ext,block[2])
    for (const fn of info.functions) functions.push({...fn,line:fn.line+offset})
    for (const key of info.env) env.add(key)
    refs.push(...info.refs)
    parseErrors += info.parseErrors
  }
  return {refs,functions,env:[...env],parseErrors}
}

function environmentReader(ast) {
  const direct = node => ts.isPropertyAccessExpression(node) && node.name.text === 'env' &&
    ['process','import.meta'].includes(node.expression.getText(ast))
  const aliases = new Set(), declarations = new Set()
  let checker
  return node => {
    const parameter = ts.isParameter(node)
    const constant = ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const)
    if ((parameter || constant) && ts.isIdentifier(node.name) && node.initializer && direct(node.initializer)) {
      aliases.add(node.name.text)
      declarations.add(node)
    }
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false
    const base = node.expression
    if (direct(base)) return true
    if (!ts.isIdentifier(base) || !aliases.has(base.text)) return false
    // 只有遇到候选别名才绑定当前文件的符号。无须加载依赖或执行被扫描的代码。
    if (!checker) {
      const options = { allowJs:true, noLib:true, noResolve:true, types:[] }
      const host = ts.createCompilerHost(options)
      host.getSourceFile = file => file === ast.fileName ? ast : undefined
      checker = ts.createProgram([ast.fileName],options,host).getTypeChecker()
    }
    return declarations.has(checker.getSymbolAtLocation(base)?.valueDeclaration)
  }
}

function parseScript(file,source) {
  const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind)
  const refs = [], functions = [], env = new Set()
  const readsEnvironment = environmentReader(ast)
  function visit(node) {
    let target, kind = 'sync'
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      target = node.moduleSpecifier
      const clause = ts.isImportDeclaration(node) ? node.importClause : node
      const names = clause?.namedBindings ?? clause?.exportClause
      if (clause?.isTypeOnly || (!clause?.name && names?.elements?.length &&
        names.elements.every(e => e.isTypeOnly))) kind = 'type'
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      target = node.arguments[0]
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.findAncestor(node,ts.isFunctionLike)) kind = 'lazy'
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      target = node.moduleReference.expression
      if (node.isTypeOnly) kind = 'type'
    }
    if (target && ts.isStringLiteralLike(target)) refs.push({ name: target.text, kind })
    if (readsEnvironment(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text :
        ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : ''
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env.add(key)
    }
    if (ts.isFunctionLike(node) && node.body && node.body.getWidth(ast) >= 200) {
      const body = node.body.getText(ast)
      const name = node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : null)
      functions.push({
        name: name && ts.isIdentifier(name) ? name.text : '(anonymous)',
        line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
        lines: body.split('\n').length,
        digest: createHash('sha256').update(body).digest('hex'),
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return { refs, functions, env: [...env], parseErrors: ast.parseDiagnostics.length }
}

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.json']

export function resolveLocal(files, project, from, name) {
  const spec = name.split(/[?#]/)[0]
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return undefined
  const folder = from.slice(project.length + 1).split('/')[0]
  const src = ['frontend', 'web', 'backend'].includes(folder) ? folder + '/src' : 'src'
  const raw = spec.startsWith('@/') ? path.join(project, src, spec.slice(2)) : path.join(path.dirname(from), spec)
  const withoutJs = raw.replace(/\.jsx?$/, '')
  for (const candidate of [raw, ...extensions.map(x => withoutJs + x), ...extensions.map(x => raw + '/index' + x)]) {
    if (files.has(candidate)) return candidate
  }
  return null
}

// Tarjan 强连通分量。按边记录例外，已有环中新增的边也必须复审。
export function cycleEdges(edges, includeLazy = false) {
  const graph = new Map()
  for (const [a, b, kind] of edges) {
    if (kind === 'type' || (kind === 'lazy' && !includeLazy)) continue
    if (!graph.has(a)) graph.set(a, [])
    graph.get(a).push(b)
  }
  const index = new Map(), low = new Map(), stack = [], active = new Set(), component = new Map()
  function visit(v) {
    const n = index.size
    index.set(v, n)
    low.set(v, n)
    active.add(v)
    stack.push(v)
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v), low.get(w)))
      } else if (active.has(w)) low.set(v, Math.min(low.get(v), index.get(w)))
    }
    if (low.get(v) !== n) return
    let w
    do {
      w = stack.pop()
      active.delete(w)
      component.set(w, v)
    } while (w !== v)
  }
  for (const v of graph.keys()) if (!index.has(v)) visit(v)
  return edges.filter(([a,b,kind]) => kind !== 'type' && (kind !== 'lazy' || includeLazy) && component.has(a) && component.get(a) === component.get(b))
}

export function boundary(from, to, project, destination) {
  if (project !== destination) return '跨项目'
  const layer = file => file.slice(project.length + 1).split('/')[0]
  const a = layer(from), b = layer(to)
  const browser = new Set(['frontend', 'web', 'public', 'desktop', 'miniprogram'])
  const server = new Set(['backend', 'server', 'api'])
  if ((browser.has(a) && server.has(b)) || (server.has(a) && browser.has(b)) ||
    (a === 'shared' && (browser.has(b) || server.has(b)))) return '跨层'
}
