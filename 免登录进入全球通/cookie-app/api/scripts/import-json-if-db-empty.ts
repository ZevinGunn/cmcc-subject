import 'dotenv/config'

import fs from 'node:fs'
import { legacyPaths } from './legacyJson.js'
import { getPrisma } from '../services/prisma.js'

async function main() {
  const prisma = getPrisma()
  const accountCount = await prisma.account.count()
  if (accountCount > 0) {
    process.stdout.write(`skip import: database already has accounts=${accountCount}\n`)
    return
  }

  const { accountsPath, linksPath } = legacyPaths(process.env, true)

  if (!fs.existsSync(accountsPath) && !fs.existsSync(linksPath)) {
    process.stdout.write('skip import: no legacy json files found\n')
    return
  }

  const module = await import('./import-json-to-db.js')
  if (typeof module.main !== 'function') {
    throw new Error('import-json-to-db main() not found')
  }
  await module.main()
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`import-if-empty failed: ${message}\n`)
  process.exit(1)
})
