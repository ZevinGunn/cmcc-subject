import 'dotenv/config'

import { readLegacyStores } from './legacyJson.js'
import { getPrisma } from '../services/prisma.js'
import { encryptJson, maybeEncryptString } from '../services/cryptoBox.js'
import { upsertEncryptedCredentialRow } from '../services/credentialsStore.js'

function parseIsoDate(value?: string): Date | null {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return d
}

export async function main() {
  const prisma = getPrisma()

  const { accountsRaw, linksRaw } = await readLegacyStores()
  const accounts = Object.values(accountsRaw.accounts)

  let upserted = 0
  for (const rec of accounts) {
    const cookieEnc = rec.cookie ? maybeEncryptString(rec.cookie) : null
    const cookieUpdatedAt = parseIsoDate(rec.cookieUpdatedAt)
    const cookieCheckedAt = parseIsoDate(rec.cookieCheckedAt)
    const cookieInvalidAt = parseIsoDate(rec.cookieInvalidAt)
    const requestHeadersEnc = rec.requestHeaders
      ? encryptJson(rec.requestHeaders)
      : null
    const newHomeUrlEnc = rec.newHomeUrl
      ? maybeEncryptString(rec.newHomeUrl)
      : null
    const qqtAccessTokenEnc = rec.qqtAccessToken
      ? maybeEncryptString(rec.qqtAccessToken)
      : null
    const qqtAccessTokenCheckedAt = parseIsoDate(rec.qqtAccessTokenCheckedAt)
    await prisma.account.upsert({
      where: { id: rec.id },
      create: {
        id: rec.id,
        phone: rec.phone ?? '',
        label: rec.label ?? null,
        displayPhone: rec.displayPhone ?? null,
        cookieEnc,
        cookieUpdatedAt,
        cookieCheckedAt,
        cookieInvalidAt,
        cookieInvalidReason: rec.cookieInvalidReason ?? null,
        requestHeadersEnc,
        newHomeUrlEnc,
        qqtAccessTokenEnc,
        qqtAccessTokenCheckedAt,
        qqtInfoEnc: rec.qqtInfo ? encryptJson(rec.qqtInfo) : null,
        createdAt: parseIsoDate(rec.createdAt) ?? new Date(),
        updatedAt: parseIsoDate(rec.updatedAt) ?? new Date(),
      },
      update: {
        phone: rec.phone ?? '',
        label: rec.label ?? null,
        displayPhone: rec.displayPhone ?? null,
        cookieEnc,
        cookieUpdatedAt,
        cookieCheckedAt,
        cookieInvalidAt,
        cookieInvalidReason: rec.cookieInvalidReason ?? null,
        requestHeadersEnc,
        newHomeUrlEnc,
        qqtAccessTokenEnc,
        qqtAccessTokenCheckedAt,
        qqtInfoEnc: rec.qqtInfo ? encryptJson(rec.qqtInfo) : null,
        updatedAt: parseIsoDate(rec.updatedAt) ?? new Date(),
      },
    })
    if (cookieEnc || requestHeadersEnc || newHomeUrlEnc || qqtAccessTokenEnc) {
      await upsertEncryptedCredentialRow({
        accountId: rec.id,
        cookieEnc,
        cookieUpdatedAt,
        cookieCheckedAt,
        cookieInvalidAt,
        cookieInvalidReason: rec.cookieInvalidReason ?? null,
        requestHeadersEnc,
        newHomeUrlEnc,
        qqtAccessTokenEnc,
	        qqtAccessTokenCheckedAt,
	        yunpanSessionEnc: null,
	        yunpanSessionUpdatedAt: null,
	        cmccAppCookieEnc: null,
	        cmccAppCookieUpdatedAt: null,
	        aigouSessionEnc: null,
	        aigouSessionUpdatedAt: null,
	        cocPackageSessionsEnc: null,
	        cocPackageSessionsUpdatedAt: null,
	        wedRechargeCookieEnc: null,
	        wedRechargeCookieUpdatedAt: null,
	        loginMetaEnc: null,
	      })
    }
    upserted += 1
  }

  let linkCount = 0
  let linkEdges = 0

  if (linksRaw && linksRaw.version === 1 && linksRaw.links) {
    const links = Object.values(linksRaw.links)
    for (const link of links) {
      await prisma.publicLink.upsert({
        where: { id: link.id },
        create: {
          id: link.id,
          createdAt: parseIsoDate(link.createdAt) ?? new Date(),
          updatedAt: parseIsoDate(link.updatedAt) ?? new Date(),
        },
        update: {
          updatedAt: parseIsoDate(link.updatedAt) ?? new Date(),
        },
      })
      linkCount += 1

      const validAccountIds = (link.accountIds ?? []).filter(Boolean)
      for (const accountId of validAccountIds) {
        const exists = await prisma.account.findUnique({
          where: { id: accountId },
          select: { id: true },
        })
        if (!exists) continue
        await prisma.publicLinkAccount
          .upsert({
            where: { linkId_accountId: { linkId: link.id, accountId } },
            create: { linkId: link.id, accountId },
            update: {},
          })
          .catch(() => undefined)
        linkEdges += 1
      }
    }
  }

  process.stdout.write(
    `import ok: accounts=${upserted}, links=${linkCount}, link_accounts=${linkEdges}\n`,
  )
}

const shouldRunDirectly = process.argv[1]?.endsWith('import-json-to-db.ts') ||
  process.argv[1]?.endsWith('import-json-to-db.js')

if (shouldRunDirectly) {
  main().catch((e) => {
    process.stderr.write(
      `import failed: ${e instanceof Error ? e.message : String(e)}\n`,
    )
    process.exit(1)
  })
}
