// 只参与 tsc。保留常规响应、带请求标识响应以及错误详情字段的区别。
import type { ApiResp } from '../services/cmccTypes.js'
import type { BasicApiResponse, DetailedApiResponse, TracedApiResponse } from '../../shared/apiResponse.js'

const basic = { ok: false, message: '错误' } satisfies BasicApiResponse<number>
void ({ ...basic, phase: 'check', debug: {} } satisfies ApiResp<number>)
const traced = { ...basic, requestId: 'example', errorCode: 'DENIED' } satisfies TracedApiResponse<number>
void ({ ...traced, response: false } satisfies DetailedApiResponse<number>)

// @ts-expect-error 严格成功响应需要请求标识。
void ({ ok: true, data: 1 } satisfies TracedApiResponse<number>)
// @ts-expect-error 严格失败响应需要错误码。
void ({ ...basic, requestId: 'example' } satisfies DetailedApiResponse<number>)
// @ts-expect-error 普通路由的失败响应不接受 response 明细。
void ({ ...traced, response: false } satisfies TracedApiResponse<number>)
// @ts-expect-error 普通查询不接受账号诊断字段。
void ({ ...basic, debug: {} } satisfies BasicApiResponse<number>)
