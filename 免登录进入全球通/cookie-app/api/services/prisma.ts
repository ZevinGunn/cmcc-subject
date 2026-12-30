import { PrismaClient } from '@prisma/client'
import { loadRuntimeConfig, withPrismaConnectionLimit } from './runtimeConfig.js'

let prisma: PrismaClient | null = null

export function getPrisma(): PrismaClient {
  if (!prisma) {
    loadRuntimeConfig()
    prisma = new PrismaClient({
      datasourceUrl: withPrismaConnectionLimit(process.env.DATABASE_URL || ''),
      log:
        process.env.PRISMA_LOG?.trim() === '1'
          ? ['query', 'warn', 'error']
          : ['warn', 'error'],
    })
  }
  return prisma
}
