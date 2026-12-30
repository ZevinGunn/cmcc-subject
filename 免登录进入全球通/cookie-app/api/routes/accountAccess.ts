import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import { getAccountById, listAccountSummaries, type AccountSummary } from '../services/accountsStore.js'
import { isAdminRequest, resolveScopedPermission } from '../services/serviceLoginGuard.js'
import { findCurrentUser, listUserAccountSummaries, type UserRecord } from '../services/userAuthStore.js'
import { fail } from './routeError.js'

export type AccountAccess =
  | { ownerKey: 'admin'; isAdmin: true; userId?: never }
  | { ownerKey: `user:${string}`; isAdmin: false; userId: string }

type Denied = { status: 401 | 403; message: string; errorCode: string }
type QueryScope = 'businessQuery' | 'shopQuery'
type Summary = Pick<AccountSummary, 'id' | 'label' | 'phone' | 'phoneMasked' | 'displayPhone'>
type Sources = {
  isAdminRequest: typeof isAdminRequest
  findCurrentUser(req: Request): Promise<Pick<UserRecord, 'id' | 'permissions'> | null>
  listAccountSummaries(options: { includeDisabled: false }): Promise<Summary[]>
  listUserAccountSummaries(userId: string): Promise<Summary[]>
  getAccountById(id: string): Promise<{ id: string } | null>
}

export function maskPhone(value: unknown): string {
  return String(value || '').replace(/1\d{10}/g, (phone) => `${phone.slice(0, 3)}****${phone.slice(-4)}`)
}

function safeAccount(account: Summary) {
  return {
    id: account.id,
    label: maskPhone(account.label || account.phoneMasked || account.phone || '未命名账号'),
    phoneMasked: maskPhone(account.phoneMasked || account.phone || ''),
    displayPhone: maskPhone(account.displayPhone || account.phoneMasked || account.phone || ''),
  }
}

export function createAccountAccess(sources: Sources) {
  function gate(permission: 'businessOrder' | 'benefitActivity') {
    // 订购和活动以管理员身份优先，避免读取或续期无关的普通用户会话。
    async function check(req: Request): Promise<AccountAccess | Denied> {
      if (sources.isAdminRequest(req)) return { ownerKey: 'admin', isAdmin: true }
      const user = await sources.findCurrentUser(req)
      if (!user) return { status: 401, message: '请先登录账号中心', errorCode: 'UNAUTHENTICATED' }
      if (!user.permissions[permission]) {
        return permission === 'businessOrder'
          ? { status: 403, message: '当前用户未开启业务订购权限', errorCode: 'BUSINESS_ORDER_FORBIDDEN' }
          : { status: 403, message: '当前用户未开启权益活动权限', errorCode: 'BENEFIT_ACTIVITY_FORBIDDEN' }
      }
      return { ownerKey: `user:${user.id}`, isAdmin: false, userId: user.id }
    }

    async function resolve(req: Request, res: Response, requestId: string) {
      const access = await check(req)
      if (!('errorCode' in access)) return access
      fail(res, access.status, access.message, requestId, access.errorCode)
      return null
    }

    function accountList(handleError: (res: Response, error: unknown, requestId: string) => void) {
      return async (req: Request, res: Response) => {
        const requestId = crypto.randomUUID()
        try {
          const access = await resolve(req, res, requestId)
          if (!access) return
          const accounts = access.isAdmin
            ? await sources.listAccountSummaries({ includeDisabled: false })
            : await sources.listUserAccountSummaries(String(access.userId))
          res.json({ ok: true, data: { accounts: accounts.map(safeAccount) }, requestId })
        } catch (error) {
          handleError(res, error, requestId)
        }
      }
    }

    return { check, resolve, accountList }
  }

  async function findLinkedAccount(userId: string, accountId: string) {
    const accounts = await sources.listUserAccountSummaries(userId)
    return accounts.find((account) => account.id === accountId)
  }

  async function canUseBroadbandAccount(access: AccountAccess, accountId: string): Promise<boolean> {
    if (access.isAdmin) return Boolean(await sources.getAccountById(accountId))
    return Boolean(await findLinkedAccount(String(access.userId), accountId))
  }

  // 查询先看用户绑定。双重身份下，已绑定账号的退订必须遵守普通用户的对应权限。
  async function canQueryAccount(req: Request, accountId: string, scope: QueryScope) {
    const user = await sources.findCurrentUser(req)
    if (user && await findLinkedAccount(user.id, accountId)) return { ok: true }
    if (sources.isAdminRequest(req)) return { ok: true }
    if (!user) return { ok: false, message: '请先登录专属账号' }
    return { ok: false, message: scope === 'businessQuery' ? '只能查询当前用户已关联账号' : '只能操作当前用户已关联账号' }
  }

  async function canUnsubscribe(req: Request, accountId: string, scope: QueryScope): Promise<boolean> {
    const user = await sources.findCurrentUser(req)
    const ownsAccount = Boolean(user && accountId && await findLinkedAccount(user.id, accountId))
    return resolveScopedPermission({
      currentUserOwnsResource: ownsAccount,
      currentUserPermission: Boolean(user?.permissions[scope]),
      isAdmin: sources.isAdminRequest(req),
    })
  }

  return {
    orderAccess: gate('businessOrder'),
    activityAccess: gate('benefitActivity'),
    findLinkedAccount,
    canUseBroadbandAccount,
    canQueryAccount,
    canUnsubscribe,
  }
}

export const { orderAccess, activityAccess, findLinkedAccount, canUseBroadbandAccount, canQueryAccount, canUnsubscribe } =
  createAccountAccess({ isAdminRequest, findCurrentUser, listAccountSummaries, listUserAccountSummaries, getAccountById })
