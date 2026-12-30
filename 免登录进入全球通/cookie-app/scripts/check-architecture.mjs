import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const activationRules = new Set([
  'computeActivationCookieValidity', 'computeCookieValid', 'parseActivationPayload', 'parseActivationSummary',
])

function dependency(node) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause
    const names = clause?.namedBindings
    const onlyTypes = clause?.isTypeOnly || (!clause?.name && names && ts.isNamedImports(names)
      && names.elements.length && names.elements.every(item => item.isTypeOnly))
    return [node.moduleSpecifier, onlyTypes ? 'type' : 'import']
  }
  if (ts.isExportDeclaration(node)) {
    const names = node.exportClause
    const onlyTypes = node.isTypeOnly || (names && ts.isNamedExports(names)
      && names.elements.length && names.elements.every(item => item.isTypeOnly))
    return [node.moduleSpecifier, onlyTypes ? 'type' : 'export']
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return [node.argument.literal, 'type']
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return [node.moduleReference.expression, node.isTypeOnly ? 'type' : 'import']
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
    return [node.arguments[0], 'dynamic']
  }
}

export function scan(root) {
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
  if (config.error) throw new Error(String(config.error.messageText))
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cts', '.cjs'],
    ['**/vendor/**', '**/tests/**', '**/scripts/**', '**/*.d.ts'],
    ['src/**/*', 'api/**/*', 'shared/**/*'])
  const relative = file => path.relative(root, file).split(path.sep).join('/')
  const graph = new Map(files.map(file => [relative(file), []]))
  const cache = ts.createModuleResolutionCache(root, file => file, options)
  const issues = new Set()
  for (const file of files) {
    const from = relative(file)
    const source = ts.createSourceFile(file, ts.sys.readFile(file), ts.ScriptTarget.Latest)
    function visit(node) {
      if (from !== 'shared/accountActivation.ts' && ts.isFunctionDeclaration(node)
        && node.name && activationRules.has(node.name.text)) {
        issues.add('账号激活规则请使用 shared/accountActivation.ts ' + from)
      }
      if ((from.startsWith('api/routes/') || from === 'api/app.ts') && ts.isFunctionDeclaration(node)
        && node.name && ['isLocalRequest', 'isAdminRequest', 'parseCookieHeader'].includes(node.name.text)) {
        issues.add('入口请求校验请使用 api/services/serviceLoginGuard.ts ' + from)
      }
      if (from !== 'shared/apiResponse.ts' && ts.isTypeAliasDeclaration(node)
        && ['ApiResp', 'ApiResponse'].includes(node.name.text) && ts.isUnionTypeNode(node.type)) {
        issues.add('通用响应联合类型请使用 shared/apiResponse.ts ' + from)
      }
      const edge = dependency(node)
      if (edge && edge[0] && ts.isStringLiteralLike(edge[0])) {
        const resolved = ts.resolveModuleName(edge[0].text, file, options, ts.sys, cache).resolvedModule
        const to = resolved && relative(resolved.resolvedFileName)
        if (graph.has(to)) graph.get(from).push({ to, kind: edge[1] })
      }
      if (from.startsWith('api/routes/') && from !== 'api/routes/routeError.ts'
        && ts.isFunctionDeclaration(node) && node.name?.text === 'fail' && node.parameters[0]?.name.getText(source) === 'res') {
        issues.add('路由错误请使用 api/routes/routeError.ts ' + from)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  function reaches(from, target, seen = new Set()) {
    if (from === target) return true
    if (seen.has(from)) return false
    seen.add(from)
    return graph.get(from).some(({ to, kind }) => kind !== 'type' && reaches(to, target, seen))
  }
  const edges = []
  for (const [from, dependencies] of graph) {
    for (const { to, kind } of dependencies) {
      edges.push({ from, to, kind })
      const edge = kind + ' ' + from + ' -> ' + to
      if ((from.startsWith('shared/') && !to.startsWith('shared/'))
        || (from.startsWith('src/') && to.startsWith('api/'))
        || (from.startsWith('api/') && to.startsWith('src/'))
        || (from.startsWith('api/services/') && to.startsWith('api/routes/'))
        || (from.startsWith('src/v2/lib/') && from !== 'src/v2/lib/panelPages.ts' && to.startsWith('src/v2/pages/'))) {
        issues.add('跨层 ' + edge)
      }
      if (kind !== 'type' && reaches(to, from)) issues.add('循环 ' + edge)
    }
  }
  return { files: [...graph.keys()], edges, issues: [...issues].sort() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = scan(process.cwd())
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('架构检查', result.files.length, '个模块，', result.edges.length, '条依赖，', result.issues.length, '项存量偏离')
  }
  if (result.issues.length) {
    console.error(result.issues.join('\n'))
    process.exitCode = 1
  }
}
