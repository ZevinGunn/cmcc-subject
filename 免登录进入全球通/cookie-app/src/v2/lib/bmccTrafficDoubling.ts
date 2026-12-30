import type { BmccActivityConfig } from './bmccActivityOrderApi'

// 用户提供的候选 productCode；金额不随档位推断，受理以上游响应为准。
export const TRAFFIC_DOUBLING_TIERS = [
  { flow: 10, productCode: '111602056550' },
  { flow: 15, productCode: '111602056551' },
  { flow: 20, productCode: '111602056552' },
  { flow: 30, productCode: '111602054461' },
  { flow: 40, productCode: '111602054462' },
  { flow: 60, productCode: '111602054463' },
  { flow: 80, productCode: '111602054464' },
  { flow: 100, productCode: '111602054465' },
] as const

export function trafficPlanFee(config: BmccActivityConfig): string {
  return config.mtOtherParams?.startsWith('1-') ? config.mtOtherParams.slice(2) : ''
}

export function trafficParametersReady(config: BmccActivityConfig): boolean {
  const fee = trafficPlanFee(config)
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(config.productShowCode || '')
    && fee.length <= 40 && /^\d+(?:\.\d{1,2})?$/.test(fee)
}
