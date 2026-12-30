import http from "@/plugins/axios";

export interface ApiResponse<T = any> {
  status: number;
  msg?: string;
  data?: T;
  cookies?: Record<string, string>[];
}

export interface ProductItem {
  id: number;
  qyName: string;
  stock: number;
  transferable: number;
  levelable: string;
  phase: string;
  isRandom: boolean;
  status: number;
}

export interface FamilyMember {
  familyMemNum: string;
  showFamilyMemNum: string;
  familyMemName: string;
}

export const PRODUCT_PHASE_LABEL: Record<string, string> = {
  "1": "美食",
  "2": "生活",
  "3": "娱乐",
  "4": "知识",
};

export const PRODUCT_PHASE_LIST = Object.keys(PRODUCT_PHASE_LABEL);

export function sendSmsCode(phone: string, sspId?: string) {
  return http.post<ApiResponse>("/sms/send", { phone, sspId });
}

export function smsLogin(phone: string, smsCode: string, whiteList?: boolean) {
  return http.post<ApiResponse>("/login", { phone, smsCode, whiteList });
}

function withAccessToken(accessToken?: string) {
  return accessToken
    ? {
        headers: {
          "x-access-token": accessToken,
        },
      }
    : {};
}

export function fetchUserProfile(accessToken?: string) {
  return http.get<ApiResponse>("/user/profile", withAccessToken(accessToken));
}

export function logout() {
  return http.post("/logout");
}

export function fetchProducts(phase = "2", accessToken?: string) {
  return http.get<ApiResponse<{ prodList: ProductItem[]; phase: string }>>(
    "/products",
    {
      params: { phase },
      ...withAccessToken(accessToken),
    }
  );
}

export function redeemProduct(
  payload: {
    productId: number;
    receivePhone?: string;
    channelCode?: string;
    isRandom?: number;
    sourece?: number;
  },
  accessToken?: string
) {
  return http.post<ApiResponse>(
    "/products/redeem",
    payload,
    withAccessToken(accessToken)
  );
}

export function redeemStarDayProduct(
  payload: {
    productId: number;
  },
  accessToken?: string
) {
  return http.post<ApiResponse>(
    "/star-day/redeem",
    payload,
    withAccessToken(accessToken)
  );
}

export function fetchFamilyMembers(accessToken?: string) {
  return http.get<
    ApiResponse<{
      familyList: FamilyMember[];
      num?: number;
    }> & { familyList?: FamilyMember[] }
  >("/family", withAccessToken(accessToken));
}

export function applyManualToken(accessToken: string, maxAge = 7200) {
  return http.post<ApiResponse>("/manual/token", { accessToken, maxAge });
}

export interface LoungeActivity {
  actId: string;
  title: string;
  totalNum?: number;
  usedNum?: number;
  remainFreeNum?: number;
  remainOrderNum?: number;
  remainReceiveNum?: number;
  remainingFreeNum?: number;
  remainingOrderNum?: number;
  supplierInfos?: LoungeSupplier[];
  [key: string]: any;
}

export interface LoungeSupplier {
  supplierId: number;
  supplierCode?: string;
  title?: string;
  goodsInfoList?: LoungeSku[];
}

export interface LoungeSku {
  skuId: string;
  goodsCode?: string;
  title?: string;
}

export interface LoungeSite {
  id: string;
  networkName?: string;
  serviceTime?: string;
  locationDescription?: string;
  siteType?: number;
  outletAttribute?: number;
  [key: string]: any;
}

function loungeRequest<T = any>(path: string, payload: Record<string, any>, accessToken?: string) {
  return http.post<ApiResponse<T>>(path, payload, withAccessToken(accessToken));
}

export function checkLoungeSession(accessToken?: string) {
  return loungeRequest("/lounge/session", {}, accessToken);
}

export function fetchLoungeRights(accessToken?: string, channelCode = "74187") {
  return loungeRequest("/lounge/rights", { channelCode }, accessToken);
}

export function fetchLoungeGoods(actId: string, accessToken?: string, channelCode = "74187") {
  return loungeRequest("/lounge/goods", { actId, channelCode }, accessToken);
}

export function fetchLoungeUsed(accessToken?: string, channelCode = "74187") {
  return loungeRequest("/lounge/used", { channelCode }, accessToken);
}

export function fetchLoungeSites(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/sites", payload, accessToken);
}

export function checkLoungePosition(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/position", payload, accessToken);
}

export function fetchLoungeSecondary(accessToken?: string) {
  return loungeRequest("/lounge/secondary", {}, accessToken);
}

export function verifyLoungeCaptcha(payload: { ticket: string; randstr: string }, accessToken?: string) {
  return loungeRequest("/lounge/captcha", payload, accessToken);
}

export function sendLoungeSms(accessToken?: string) {
  return loungeRequest("/lounge/sms/send", {}, accessToken);
}

export function verifyLoungeSms(smsCode: string, accessToken?: string) {
  return loungeRequest("/lounge/sms/verify", { smsCode }, accessToken);
}

export function useLounge(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/use", payload, accessToken);
}

export function sendLoungeLoginSms(phone: string) {
  return http.post<ApiResponse>("/lounge/login/sms", { phone });
}

export function loungeLogin(phone: string, smsCode: string, accessToken?: string) {
  return http.post<ApiResponse>("/lounge/login", { phone, smsCode }, withAccessToken(accessToken));
}

export function fetchLoungeRecommended(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/recommended", payload, accessToken);
}

export function fetchLoungeRegions(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/regions", payload, accessToken);
}

export function fetchLoungeOutlets(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/outlets", payload, accessToken);
}

export function fetchLoungeSiteDetail(payload: Record<string, any>, accessToken?: string) {
  return loungeRequest("/lounge/site-detail", payload, accessToken);
}
