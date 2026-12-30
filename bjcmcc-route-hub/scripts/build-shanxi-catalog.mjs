import { readFile, writeFile } from 'node:fs/promises'
import { buildShanxiCatalog } from '../backend/src/services/shanxiCatalog.js'

const source = process.argv[2]
if (!source) throw new Error('请提供 extract-routes.cjs 输出的 routes.json 文件路径')
const catalog = buildShanxiCatalog(JSON.parse(await readFile(source, 'utf8')))
await writeFile(new URL('../backend/data/seed-shanxi-catalog.json', import.meta.url), `${JSON.stringify(catalog, null, 2)}\n`)
console.log(`已生成 ${catalog.routes.length} 个山西移动页面，${catalog.categories.length} 个分类`)
