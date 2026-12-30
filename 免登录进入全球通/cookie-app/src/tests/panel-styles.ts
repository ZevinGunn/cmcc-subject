import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postcss from 'postcss'

const directory = fileURLToPath(new URL('../v2/', import.meta.url))
const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.css'))
assert.ok(files.length, '未找到面板样式')
const issues: string[] = []
for (const file of files) {
  const path = join(directory, file)
  postcss.parse(readFileSync(path, 'utf8'), { from: path }).walkDecls(decl => {
    const prop = decl.prop.toLowerCase()
    const value = decl.value.toLowerCase()
    const rule = decl.parent
    const card = rule?.type === 'rule' && rule.selectors.some(s =>
      /\.(?:panel-surface|panel-workspace-body|(?:[\w-]+-)?card)(?::[\w-]+)*$/.test(s))
    const oversized = (value.match(/(?:\d*\.)?\d+px\b/g) ?? []).some(px => parseFloat(px) > 12)
    if (
      (/^(?:background(?:-image)?|--.+)$/.test(prop) && /(?:linear|radial|conic)-gradient\(/.test(value)) ||
      (/^(?:-webkit-)?backdrop-filter$/.test(prop) && value.includes('blur(')) ||
      (/^font(?:-size)?$/.test(prop) && /\d(?:[sld]?v[wh]|vmin|vmax)\b/.test(value)) ||
      (prop === 'letter-spacing' && /^-(?:\d|\.)/.test(value)) ||
      (card && /^border(?:-[\w-]+)?-radius$/.test(prop) && oversized)
    ) issues.push(file + ':' + decl.source?.start?.line + ' ' + decl.toString())
  })
}
assert.deepEqual(issues, [], '面板样式不符合约定')
