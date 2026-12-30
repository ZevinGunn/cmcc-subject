import type { BmccActivityConfig, BmccJsonObject } from '../lib/bmccActivityOrderApi'
import { TRAFFIC_DOUBLING_TIERS, trafficPlanFee } from '../lib/bmccTrafficDoubling'

export default function V2TrafficDoublingTerms({ details, config }: { details: BmccJsonObject; config?: BmccActivityConfig }) {
  const manual = config?.trafficParameterSource === 'manual'
  const fee = manual ? trafficPlanFee(config) : details.plan_fee
  const planFee = fee === undefined || fee === '' ? '未返回' : `${String(fee)} 元${manual ? '（手动填写）' : ''}`
  const [returnedFlow, penalty] = String(details.productDesc || '').split('|')
  const flow = manual ? TRAFFIC_DOUBLING_TIERS.find((item) => item.productCode === config.productShowCode)?.flow : returnedFlow
  return (
    <section aria-label="欢畅流量翻番合约条款" className="mt-4 border-y border-zinc-200 py-4 text-sm text-zinc-800">
      <h3 className="font-semibold text-zinc-950">欢畅流量翻番活动 · 24个月合约</h3>
      <dl className="mt-3 grid gap-3 sm:grid-cols-3">
        <div><dt className="text-xs text-zinc-500">每月承诺实付通信费</dt><dd className="mt-1 font-semibold">{planFee}</dd></div>
        <div><dt className="text-xs text-zinc-500">{manual ? '所选流量档位' : '每月赠送国内通用流量'}</dt><dd className="mt-1 font-semibold">{flow ? `${flow} GB${manual ? '（待上游确认）' : ''}` : '未返回'}</dd></div>
        <div><dt className="text-xs text-zinc-500">第2–23个月退订合约款</dt><dd className="mt-1 font-semibold">{manual ? '待上游确认' : penalty ? `${penalty} 元` : '未返回'}</dd></div>
      </dl>
      <p className="mt-3 leading-6">入网6个月以上可办理，办理后立即生效。合约期24个自然月，到期自动失效；参与其他承诺消费活动时按较高金额计算，整月停机仍按承诺金额扣费。</p>
      <p className="mt-2 leading-6">赠送流量不含港澳台，优先于套内流量使用，不分享、不结转、不转赠。合约期内须持续使用中国移动网络；变更、退订、销户或携转需承担违约责任。</p>
      <p className="mt-2 leading-6">通信消费不含非通信类产品、违约金及为其他人代付的副卡、宽带等费用。可通过10086或营业厅退订，资源于当月底失效。</p>
    </section>
  )
}
