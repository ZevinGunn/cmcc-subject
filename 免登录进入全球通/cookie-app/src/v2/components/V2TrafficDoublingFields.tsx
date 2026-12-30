import type { BmccActivityConfig } from '../lib/bmccActivityOrderApi'
import { TRAFFIC_DOUBLING_TIERS, trafficPlanFee } from '../lib/bmccTrafficDoubling'

export default function V2TrafficDoublingFields({ config, onChange, disabled }: {
  config: BmccActivityConfig
  onChange: (config: BmccActivityConfig) => void
  disabled?: boolean
}) {
  const tier = TRAFFIC_DOUBLING_TIERS.find((item) => item.productCode === config.productShowCode)
  const update = (patch: Partial<BmccActivityConfig>) => onChange({ ...config, ...patch, trafficParameterSource: 'manual' })
  const inputClass = 'h-10 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 text-sm outline-none focus:border-emerald-600 disabled:opacity-50'
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-3">
      <div className="grid min-w-0 gap-3 sm:grid-cols-3">
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-zinc-700">业务档位</span>
          <select aria-label="业务档位" value={tier?.productCode || ''} onChange={(event) => update({ productShowCode: event.target.value })} className={inputClass}>
            <option value="">自定义 / 初始化返回</option>
            {TRAFFIC_DOUBLING_TIERS.map((item) => <option key={item.productCode} value={item.productCode}>{item.flow}GB · {item.productCode}</option>)}
          </select>
        </label>
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-zinc-700">资源编码 productCode</span>
          <input value={config.productShowCode || ''} maxLength={128} autoComplete="off" onChange={(event) => update({ productShowCode: event.target.value.trim() })} className={inputClass} />
        </label>
        <label className="min-w-0 space-y-1.5">
          <span className="text-xs font-medium text-zinc-700">承诺消费 plan_fee（元/月）</span>
          <input value={trafficPlanFee(config)} maxLength={40} inputMode="decimal" autoComplete="off" placeholder="填写承诺金额" onChange={(event) => update({ mtOtherParams: `1-${event.target.value.trim()}` })} className={inputClass} />
        </label>
      </div>
      <p className="text-xs leading-5 text-zinc-500">参数来源：{config.trafficParameterSource === 'manual' ? '手动确认' : '运营商初始化'}。提交资源字段为 productShowCode；承诺金额按填写值提交，档位受理以上游返回为准。</p>
    </fieldset>
  )
}
