import { Prisma, type PrismaClient } from '@prisma/client'
import { createHash } from 'node:crypto'
import { decryptJson } from './cryptoBox.js'
import { logEvent } from './logStore.js'
import { LuckyThreeDayError, type LuckyActionResult, type LuckyQualification, type LuckySignStatus } from './luckyThreeDay.js'
import { getPrisma } from './prisma.js'

const luckyActions = {
  status: '状态查询', sign: '签到', qualification: '资格核验', sms: '领取短信', confirm: '领取确认',
}
const panels = {
  'lucky-three-day': {
    title: '幸运三日签',
    actions: Object.fromEntries(Object.entries(luckyActions).map(([key, label]) => ['lucky_three_day.' + key, label])),
  },
  'global-telecom': {
    title: '全球通查询',
    actions: {
      'global_telecom.overview': '状态查询', 'qqt.sign': '全球通签到', 'global_telecom.sign': '签到', 'global_telecom.resign': '补签',
      'global_telecom.reward.accept': '签到领奖', 'global_telecom.blind_box.draw': '盲盒抽奖',
      'global_telecom.blind_box.receive': '盲盒领奖', 'global_telecom.blind_box.complete-task': '盲盒任务',
      'global_telecom.blind_box.complete-all': '全部盲盒任务',
    },
  },
  'cloud-drive': { title: '移动云盘', actions: { 'yunpan.sso_link.generate': '签发入口' } },
}

export function isPanelLogSlug(slug: string): slug is keyof typeof panels {
  return Object.prototype.hasOwnProperty.call(panels, slug)
}

type Receipt = {
  state: 'done' | 'auth' | 'failed' | 'ineligible' | 'pending' | 'unknown' | 'skipped' | 'running'
  detail: string; durationMs?: number; code?: string; submitted?: boolean
}

export type LuckyOperationResult = {
  sign?: LuckySignStatus; result?: LuckyActionResult; qualification?: LuckyQualification; sms?: LuckyActionResult
} | LuckyActionResult

// 只记录受控的回执类别，不入库原文、订单信息、短信内容、票据或表单。
const luckyReceipts = {
  signed: ['done', '已回查确认今日签到'],
  unsigned: ['done', '已查询，今日未签到'],
  already: ['done', '今日已签到，未重复提交'],
  verify: ['unknown', '签到已受理，回查未确认'],
  eligible: ['done', '符合参与条件'],
  ineligible: ['ineligible', '未通过参与资格核验'],
  limited: ['ineligible', '达到活动限制'],
  soldOut: ['skipped', '签到奖励已领完'],
  disabled: ['skipped', '权益已暂停'],
  sms: ['done', '短信请求已受理，未领取权益'],
  accepted: ['pending', '领取请求已受理，到账待核实'],
  auth: ['auth', '活动授权已失效'],
  preparation: ['failed', '未取得活动会话'],
  rejected: ['failed', '活动接口未确认成功'],
  uncertain: ['unknown', '已发起请求，未取得完整回执，请先核对状态'],
  failed: ['failed', '活动查询或准备失败'],
} as const

type LuckyReceipt = keyof typeof luckyReceipts

function luckyResult(value: LuckyOperationResult): [LuckyReceipt, string?] {
  if ('success' in value) return [value.success ? 'accepted' : 'rejected', value.resultCode]
  if (value.result) return [value.sign?.signToday ? 'signed' : 'verify', value.result.resultCode]
  if (value.sign) return [value.sign.signToday ? 'signed' : 'unsigned']
  if (!value.qualification?.eligible) return ['ineligible', value.qualification?.resultCode]
  if (value.sms) return [value.sms.success ? 'sms' : 'rejected', value.sms.resultCode]
  return ['eligible', value.qualification.resultCode]
}

function luckyFailure(error: unknown, submitted: boolean): [LuckyReceipt, string?] {
  if (error instanceof LuckyThreeDayError) {
    if (error.code === 'ALREADY_SIGNED') return ['already']
    if (error.code === 'SIGN_LIMIT_REACHED') return ['limited']
    if (error.code === 'SIGN_REWARD_SOLD_OUT') return ['soldOut']
    if (error.code === 'PRODUCT_ATTEMPT_DISABLED') return ['disabled']
    if (error.code === 'QUALIFICATION_REJECTED') return ['ineligible']
    if (error.code === 'SESSION_EXPIRED' || error.code === 'COOKIE_INVALID') return ['auth']
    if (error.code === 'AIGOU_SESSION_FAILED') return ['preparation']
    if (/^UPSTREAM_-?\d{1,6}$/.test(error.code)) return ['rejected', error.code.slice(9)]
  }
  return [submitted ? 'uncertain' : 'failed']
}

// 包在已鉴权的实际操作外层，确认领取的缓存命中与并发复用均不会新增一次领取。
export async function observeLuckyOperation<T extends LuckyOperationResult>(
  action: keyof typeof luckyActions, accountId: string, requestId: string,
  run: (onSubmit: () => void) => Promise<{ value: T; reused: boolean }>,
  write = logEvent,
) {
  const start = Date.now()
  let submitted = false
  let receipt: [LuckyReceipt, string?] = ['failed']
  try {
    const response = await run(() => { submitted = true })
    receipt = luckyResult(response.value)
    return response
  } catch (error) {
    receipt = luckyFailure(error, submitted)
    throw error
  } finally {
    const [outcome, code] = receipt
    const [state, message] = luckyReceipts[outcome]
    const meta = {
      outcome, durationMs: Math.max(0, Date.now() - start),
      ...(['sign', 'sms', 'confirm'].includes(action) ? { submitted } : {}),
      ...(code && /^-?\d{1,6}$/.test(code) ? { code } : {}),
    }
    await write({ action: 'lucky_three_day.' + action, accountId, requestId, message, meta,
      level: ['done', 'pending', 'skipped'].includes(state) ? 'info' : 'warn' }).catch(() => undefined)
  }
}

type LogRow = {
  key: string; at: Date; phoneMasked: string | null; action: string; status: string
  message: string | null; meta: string | null; started: Date | null; finished: Date | null
}

function luckyReceipt(row: LogRow): Receipt {
  try {
    const meta = decryptJson<{ outcome: LuckyReceipt; code?: string; submitted?: boolean; durationMs?: number }>(row.meta!)
    if (Object.prototype.hasOwnProperty.call(luckyReceipts, meta.outcome)) {
      const [state, detail] = luckyReceipts[meta.outcome]
      return { state, detail,
        ...(typeof meta.submitted === 'boolean' ? { submitted: meta.submitted } : {}),
        ...(typeof meta.code === 'string' && /^-?\d{1,6}$/.test(meta.code) ? { code: meta.code } : {}),
        ...(Number.isSafeInteger(meta.durationMs) && meta.durationMs! >= 0 ? { durationMs: meta.durationMs } : {}),
      }
    }
  } catch { /* 损坏的单条旧记录不影响其余行。 */ }
  return { state: 'unknown', detail: '回执缺失或不可读' }
}

const batchKinds = {
  sign: '全球通签到', refresh_and_sign: '刷新并签到', global_telecom_daily: '每日任务',
  global_telecom_resign: '补签与盲盒', yunpan_activate: '云盘会话核验',
}
function batchReceipt(row: LogRow): Receipt {
  const state = ({ success: 'done', failed: 'failed', running: 'running', skipped: 'skipped' } as const)[row.status] ?? 'unknown'
  const summary = { done: '任务执行完成', failed: '部分步骤失败或待核实', running: '任务执行中', skipped: '任务已跳过', unknown: '结果待核实' }[state]
  const steps = (row.message || '').split('；').map(part => part.match(
    /^(?:今日签到已确认完成|今日已签到（已回查）|补签完成 \d{1,2}(?:\/\d{1,2})? 天|盲盒任务完成 \d{1,3}(?:\/\d{1,3})? 项|盲盒抽奖 \d{1,3} 次)(?=$|，)/,
  )?.[0]).filter(Boolean).slice(0, 4)
  const duration = row.finished && row.started ? row.finished.getTime() - row.started.getTime() : -1
  return { state, detail: [summary, ...steps].join(' · '), ...(duration >= 0 ? { durationMs: duration } : {}) }
}

function receipt(row: LogRow): Receipt {
  if (row.action.startsWith('lucky_three_day.')) return luckyReceipt(row)
  if (Object.prototype.hasOwnProperty.call(batchKinds, row.action)) return batchReceipt(row)
  const failure = row.status === 'warn' || row.status === 'error'
  if (row.action === 'yunpan.sso_link.generate') {
    return failure ? { state: 'failed', detail: '云盘入口签发失败' }
      : { state: 'done', detail: '已签发活动入口，站外参与结果未知' }
  }
  // 历史 complete-all 即使某些步骤未核实也标记为 info，仅采用明确的核验计数。
  if (row.action === 'global_telecom.blind_box.complete-all') {
    const partial = row.message?.match(/^完成 (\d{1,3})\/(\d{1,3}) 项(?:；|$)/)
    if (partial) return { state: 'unknown', detail: `核验完成 ${partial[1]}/${partial[2]} 项，其余结果待核实` }
  }
  if (failure) {
    switch (row.message) {
      case 'GLOBAL_TELECOM_SESSION_REQUIRED': return { state: 'auth', detail: '缺少活动会话', submitted: false }
      case 'GLOBAL_TELECOM_AUTH_INVALID': return { state: 'auth', detail: '授权未通过，需核对活动状态' }
      case 'GLOBAL_TELECOM_RATE_LIMIT': return { state: 'unknown', detail: '请求受限，结果待核实' }
      case 'UPSTREAM_TIMEOUT': return { state: 'unknown', detail: '上游响应超时，结果待核实' }
    }
    return row.action === 'global_telecom.overview'
      ? { state: 'failed', detail: '查询未完成' } : { state: 'unknown', detail: '未取得完整回执，结果待核实' }
  }
  if (row.action === 'global_telecom.overview') return row.message === 'ok'
    ? { state: 'done', detail: '已读取全球通概览' }
    : { state: 'unknown', detail: '部分信息未能确认' }
  if (row.action === 'global_telecom.blind_box.draw') {
    if (row.message === '本次未抽中奖品') return { state: 'done', detail: '本次未抽中奖品' }
    if (row.message?.startsWith('已抽中')) return { state: 'done', detail: '已抽中奖品，领取状态请另行核对' }
  }
  if (row.action === 'qqt.sign') return { state: 'unknown', detail: '已取得签到回执，最终状态待核实' }
  if (row.action.startsWith('global_telecom.blind_box.complete')) {
    const verified = row.message?.match(/^已核验完成 (\d{1,3}) 项盲盒任务$/)
    if (verified && Number(verified[1])) return { state: 'done', detail: verified[0] }
    if (verified || row.message?.startsWith('当前可完成的盲盒任务已完成')) {
      return { state: 'skipped', detail: '无待执行的可用盲盒任务', submitted: false }
    }
    return { state: 'unknown', detail: '未记录核验数量，结果待核实' }
  }
  return { state: 'unknown', detail: '已收到接口回执，最终状态待核实', submitted: true }
}

const PAGE_SIZE = 200
export async function getPanelLogs(slug: string, phone: string, day: string, page: number, db?: Pick<PrismaClient, '$queryRaw'>) {
  if (!isPanelLogSlug(slug) || !/^\d{0,4}$/.test(phone) || !Number.isSafeInteger(page) || page < 1 || page > 99999) {
    throw new Error('活动日志查询参数无效')
  }
  const { title, actions } = panels[slug]
  const start = new Date(day + 'T00:00:00+08:00')
  if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(start.getTime()) || new Date(day).toISOString().slice(0, 10) !== day)) throw new Error('日期无效')
  // Prisma DateTime 存 UTC 无时区列。显式使用 UTC 墙钟，避免数据库时区再转换一次。
  const window = day ? Prisma.sql`AND events.at >= ${start.toISOString().slice(0, 23)}::timestamp
    AND events.at < ${new Date(+start + 86400000).toISOString().slice(0, 23)}::timestamp` : Prisma.empty
  // 两类记录统一排序后分页，数据库只返回所需的掩码及本页回执，不加载账号凭据。
  const types = slug === 'global-telecom' ? Object.keys(batchKinds).filter(key => key !== 'yunpan_activate')
    : slug === 'cloud-drive' ? ['yunpan_activate'] : []
  const batch = types.length ? Prisma.sql`
    UNION ALL
    SELECT 'task-' || i.id, COALESCE(i."finishedAt", i."updatedAt"), i."accountId", t.type, i.status,
           i.message, NULL, i."startedAt", i."finishedAt"
    FROM "BatchTaskItem" i JOIN "BatchTask" t ON i."taskId" = t.id
    WHERE t.type IN (${Prisma.join(types)}) AND i.status <> 'pending'` : Prisma.empty
  const rows = await (db || getPrisma()).$queryRaw<LogRow[]>(Prisma.sql`
    SELECT events.key, events.at, events.action, events.status, events.message, events.meta, events.started, events.finished,
           CASE WHEN a.phone ~ '^1[0-9]{10}$' THEN left(a.phone, 3) || '****' || right(a.phone, 4) END AS "phoneMasked"
    FROM (
      SELECT 'entry-' || id::text AS key, "createdAt" AS at, "accountId", action, level AS status, message,
             ${slug === 'lucky-three-day' ? Prisma.sql`"metaEnc"` : Prisma.sql`NULL::text`} AS meta,
             NULL::timestamp AS started, NULL::timestamp AS finished
      FROM "LogEntry" WHERE action IN (${Prisma.join(Object.keys(actions))})
      ${slug === 'cloud-drive' ? Prisma.sql`AND message = 'capp'` : Prisma.empty}
      ${batch}
    ) events LEFT JOIN "Account" a ON a.id = events."accountId"
    WHERE TRUE ${window} ${phone ? Prisma.sql`AND right(a.phone, ${phone.length}::int) = ${phone}` : Prisma.empty}
    ORDER BY events.at DESC, events.key DESC OFFSET ${(page - 1) * PAGE_SIZE} LIMIT ${PAGE_SIZE + 1}
  `)
  const records = rows.slice(0, PAGE_SIZE).map(row => ({
    id: createHash('sha256').update('panel:' + row.key).digest('hex').slice(0, 32),
    slug, title, channel: 'panel' as const, taskKind: actions[row.action] ?? batchKinds[row.action],
    ...(/^1[0-9]{2}\*{4}[0-9]{4}$/.test(row.phoneMasked || '') ? { phoneMasked: row.phoneMasked } : {}),
    at: new Date(row.at.getTime() + 8 * 3600000).toISOString().replace('Z', '+08:00'), ...receipt(row),
  }))
  return { records, plans: [], page, hasMore: rows.length > PAGE_SIZE, unavailable: [] }
}
