import fs from 'node:fs/promises'
import path from 'node:path'

type AccountRecordJson = {
  id: string
  phone: string
  label?: string
  displayPhone?: string
  cookie?: string
  cookieUpdatedAt?: string
  cookieCheckedAt?: string
  cookieInvalidAt?: string
  cookieInvalidReason?: string
  requestHeaders?: Record<string, string>
  newHomeUrl?: string
  qqtAccessToken?: string
  qqtAccessTokenCheckedAt?: string
  qqtInfo?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

type AccountsStoreFileV1 = {
  version: 1
  updatedAt: string
  accounts: Record<string, AccountRecordJson>
}

type PublicLinksStoreFileV1 = {
  version: 1
  updatedAt: string
  links: Record<
    string,
    { id: string; accountIds: string[]; createdAt: string; updatedAt: string }
  >
}

// Historical CLI paths are literal. The startup existence check trims environment values.
export function legacyPaths(env = process.env, preflight = false) {
  function resolve(value: string | undefined, fallback: string) {
    const file = preflight ? value?.trim() : value
    if (!file?.trim()) return path.resolve('data', fallback)
    return path.isAbsolute(file) ? file : path.resolve(file)
  }
  return {
    accountsPath: resolve(env.ACCOUNTS_STORE_PATH, 'cmcc-accounts.json'),
    linksPath: resolve(env.PUBLIC_LINKS_STORE_PATH, 'public-links.json'),
  }
}

async function readJsonFile<T>(filePath: string): Promise<T> {
  const text = await fs.readFile(filePath, 'utf8')
  return JSON.parse(text) as T
}

export async function readLegacyStores(paths = legacyPaths()): Promise<{
  accountsRaw: AccountsStoreFileV1
  linksRaw: PublicLinksStoreFileV1 | null
}> {
  const { accountsPath, linksPath } = paths
  const accountsRaw = await readJsonFile<AccountsStoreFileV1>(accountsPath)
  if (!accountsRaw || accountsRaw.version !== 1 || !accountsRaw.accounts) {
    throw new Error(`Invalid accounts store: ${accountsPath}`)
  }

  const linksRaw = await readJsonFile<PublicLinksStoreFileV1>(linksPath).catch(
    () => null,
  )

  return { accountsRaw, linksRaw }
}
