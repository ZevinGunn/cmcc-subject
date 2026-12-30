// 通用查询与旧管理页面允许缺少 requestId 和 errorCode。
export type ApiSuccess<T> = { ok: true; data: T; message?: string; requestId?: string }
export type BasicApiFailure = { ok: false; message: string; errorCode?: string; requestId?: string }
export type BasicApiResponse<T> = ApiSuccess<T> | BasicApiFailure

// 登录、账号及 V2 客户端的错误还可能携带阶段和诊断信息。
export type ApiFailure = BasicApiFailure & { phase?: string; debug?: unknown }
export type ApiResponse<T> = ApiSuccess<T> | ApiFailure

// 这些路由必须返回请求标识，失败时还必须有错误码。
type TracedSuccess<T> = { ok: true; data: T; requestId: string }
type TracedFailure = { ok: false; message: string; errorCode: string; requestId: string }
export type TracedApiResponse<T> = TracedSuccess<T> | TracedFailure
export type DetailedApiResponse<T> = TracedSuccess<T> | (TracedFailure & { response?: unknown })
