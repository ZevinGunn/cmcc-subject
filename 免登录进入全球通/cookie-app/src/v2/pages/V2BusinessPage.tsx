import { ChevronRight, History, SearchCheck, ShoppingBag, type LucideIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import V2SearchableAccountSelect from '../components/V2SearchableAccountSelect'
import { BUSINESS, QUERY_VIEWS } from '../lib/panelNavigation'
import type { V2Account } from '../lib/types'

const descriptions: Record<string, string> = {
  '/v2/activities/information': '查看月度账单、已订业务与套餐余量',
  '/v2/benefits/global-telecom': '查看等级、成长值和星动日权益',
  '/v2/product-query': '按产品编码查询商品，维护商品库',
  '/v2/business/order': '短信验证、核对产品协议与确认订购',
}

type EntryProps = {
  label: string
  description: string
  icon: LucideIcon
  href?: string
}

function QueryRow({ label, description, icon: Icon, href }: EntryProps) {
  const content = <>
    <Icon aria-hidden="true" className="h-[18px] w-[18px] shrink-0 text-blue-600" />
    <span className="min-w-0 flex-1">
      <strong className="block text-sm font-semibold text-slate-900 group-hover:text-blue-700">{label}</strong>
      <span className="mt-1 block text-[13px] leading-5 text-slate-600">{description}</span>
    </span>
    <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400 group-hover:text-blue-600" />
  </>
  const row = 'flex items-center gap-3 px-4 py-3 sm:px-5 sm:py-4'
  if (!href) return <span role="link" aria-label={label} aria-disabled="true" className={`${row} cursor-not-allowed opacity-60`}>{content}</span>
  return <Link to={href} aria-label={label}
    className={`${row} group hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600`}>
    {content}
  </Link>
}

export default function V2BusinessPage({ accounts, pendingAccounts }: { accounts: V2Account[]; pendingAccounts?: boolean }) {
  const usableAccounts = useMemo(
    () => accounts.filter(account => account.health.status !== 'disabled'),
    [accounts],
  )
  const [accountId, setAccountId] = useState('')
  const selected = usableAccounts.find(account => account.id === accountId) || usableAccounts[0]
  const query = selected ? `?accountId=${encodeURIComponent(selected.id)}` : ''

  return (
    <div className="grid min-w-0 items-start gap-4 md:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
      <section className="panel-surface" aria-labelledby="business-current">
        <header className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4 sm:px-5">
          <h2 id="business-current" className="text-base font-semibold text-slate-900">已订业务</h2>
          <Link to="/v2/accounts" className="inline-flex min-h-8 items-center gap-1 text-[13px] text-blue-700 hover:underline">
            管理业务账号<ChevronRight aria-hidden="true" size={14} />
          </Link>
        </header>
        <div className="px-4 pb-4 pt-1 sm:px-5">
          <V2SearchableAccountSelect label="当前账号" accounts={usableAccounts} value={selected?.id || ''}
            onChange={setAccountId} allowEmpty={false} disabled={!usableAccounts.length} emptyLabel={pendingAccounts ? '请选择账号' : '没有可查询的账号'} />
          {selected && <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs leading-5 text-slate-500">
            <div className="flex gap-1"><dt>状态</dt><dd className="text-slate-800">{selected.health.label}</dd></div>
            <div className="flex gap-1"><dt>登录凭据</dt><dd className="text-slate-800">{selected.hasCookie ? '已保存' : '需重新登录'}</dd></div>
            <div className="flex min-w-0 gap-1"><dt className="shrink-0">专属链接</dt>
              <dd className="break-all text-slate-800">{selected.publicLinkIds[0] || '未分配'}</dd>
            </div>
          </dl>}
        </div>
        <div className="divide-y divide-slate-100 border-t border-slate-200">
          <QueryRow icon={SearchCheck} label="套餐、合约与宽带" description="查看主套餐、增值业务、合约限制和宽带号码"
            href={selected && `/business-query${query}`} />
          <QueryRow icon={ShoppingBag} label="商城业务" description="查询商城订购记录，支持短信验证退订"
            href={selected && `/shop-query${query}`} />
          <QueryRow icon={History} label="旧版已订业务（备用）" description="查询套餐、增值业务和基础服务，支持短信验证退订"
            href={selected && `/legacy-business-query${query}&returnTo=${encodeURIComponent(BUSINESS)}`} />
        </div>
      </section>
      <section className="panel-surface" aria-labelledby="business-services">
        <header className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 sm:px-5">
          <h2 id="business-services" className="text-base font-semibold text-slate-900">查询与办理</h2>
          <span className="text-xs text-slate-500">进入后选择或登录账号</span>
        </header>
        <div className="divide-y divide-slate-100 border-t border-slate-200">
          {QUERY_VIEWS.map(entry => <QueryRow key={entry.href} {...entry} description={descriptions[entry.href]} />)}
        </div>
      </section>
    </div>
  )
}
