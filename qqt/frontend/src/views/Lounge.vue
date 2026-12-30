<template>
  <div class="lounge-page">
    <section class="lounge-hero">
      <div>
        <p class="eyebrow">GLOBALTONE · TRAVEL RIGHTS</p>
        <h1>全球通休息室</h1>
        <p>查询机场、高铁休息室权益，完成网点位置校验和安全验证后使用权益。</p>
      </div>
      <div class="session-card">
        <label for="lounge-account">使用账号</label>
        <select id="lounge-account" v-model="selectedAccountId" @change="handleAccountChange">
          <option :value="null">请选择已登录账号</option>
          <option v-for="account in accounts" :key="account.id" :value="account.id">
            {{ accountLabel(account) }}
          </option>
        </select>
        <span :class="['session-state', sessionState === 'valid' ? 'ready' : sessionState === 'invalid' ? 'invalid' : 'muted']">
          {{ sessionLabel }}
        </span>
        <div class="session-actions">
          <button type="button" class="session-login-btn" @click="openLogin()">
            {{ sessionState === "invalid" ? "重新登录" : "进入登录" }}
          </button>
          <button type="button" class="session-add-btn" @click="openLogin(true)">新增账号</button>
        </div>
      </div>
    </section>

    <section class="workspace-grid">
      <article class="panel query-panel">
        <div class="panel-heading">
          <div>
            <span class="panel-kicker">STEP 1</span>
            <h2>查询权益</h2>
          </div>
          <button class="primary-btn" type="button" :disabled="loadingRights || !accessToken" @click="loadRights">
            {{ loadingRights ? "查询中…" : "刷新权益" }}
          </button>
        </div>
        <p v-if="!accessToken" class="hint">登录后会自动复用账号的 access_token；不会把凭证写入 URL。</p>
        <div v-else-if="!activities.length" class="empty-state">暂无权益数据，请点击刷新权益。</div>
        <div v-else class="activity-list">
          <button
            v-for="activity in activities"
            :key="activity.actId"
            type="button"
            :class="['activity-card', { active: selectedActivity?.actId === activity.actId }]"
            @click="selectActivity(activity)"
          >
            <span class="activity-icon">{{ activity.title === "airport" ? "✈" : "🚄" }}</span>
            <span class="activity-copy">
              <strong>{{ activity.title === "airport" ? "机场休息室" : activity.title === "train" ? "高铁休息室" : activity.title }}</strong>
            <small>活动 {{ activity.actId }} · 已用 {{ activity.usedNum ?? activity.usedCount ?? 0 }} / {{ activity.totalNum ?? activity.totalCount ?? "-" }}</small>
            </span>
            <span :class="['quota', remainingFree(activity) > 0 ? 'available' : 'used']">
              {{ remainingFree(activity) }} 次可用
            </span>
          </button>
        </div>
        <div v-if="usedInfo" class="used-note">
          官方使用限制状态：{{ usedInfo.useFlag === false ? "当前可查询" : "请以最终权益次数为准" }}
        </div>
      </article>

      <article class="panel site-panel">
        <div class="panel-heading">
          <div>
            <span class="panel-kicker">STEP 2</span>
            <h2>选择网点</h2>
          </div>
          <button class="secondary-btn" type="button" :disabled="loadingSites || !accessToken" @click="loadSites">
            {{ loadingSites ? "查询中…" : "查询网点" }}
          </button>
        </div>
        <div class="field-grid">
          <label>
            <span>类型</span>
            <select v-model="siteForm.siteType" @change="clearSites">
              <option value="1001">机场休息室</option>
              <option value="1002">高铁休息室</option>
            </select>
          </label>
          <label>
            <span>地区</span>
            <select v-model="siteForm.provinceCode" @change="handleProvinceChange" :disabled="loadingRegions">
              <option value="">请选择地区</option>
              <option v-for="item in provinceOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
          </label>
          <label>
            <span>城市</span>
            <select v-model="siteForm.cityCode" @change="clearSites" :disabled="loadingRegions || !siteForm.provinceCode">
              <option value="">全部城市</option>
              <option v-for="item in cityOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
          </label>
          <label class="wide-field">
            <span>网点关键词（可选）</span>
            <input v-model.trim="siteForm.networkName" placeholder="机场、车站或休息室名称" />
          </label>
          <div class="site-query-actions wide-field">
            <button class="secondary-btn" type="button" :disabled="loadingRegions || !accessToken" @click="loadRegions">{{ loadingRegions ? "加载地区…" : "切换地区" }}</button>
            <button class="secondary-btn" type="button" :disabled="loadingSites || !accessToken" @click="loadSites">{{ loadingSites ? "查询中…" : "查询地区网点" }}</button>
          </div>
        </div>
        <div class="site-list" v-if="sites.length">
          <button
            v-for="site in sites"
            :key="site.id"
            type="button"
            :class="['site-card', { active: selectedSite?.id === site.id }]"
            @click="selectSite(site)"
          >
            <span>
              <strong>{{ site.networkName || `网点 ${site.id}` }}</strong>
              <small>{{ site.id }} · {{ site.serviceTime || "服务时间以现场为准" }}</small>
            </span>
            <span class="site-check">{{ selectedSite?.id === site.id ? "已选" : "选择" }}</span>
          </button>
        </div>
        <div v-if="siteDetail" class="site-detail">
          <strong>网点权益与办理信息</strong>
          <span>{{ siteDetail.networkName || siteDetail.siteName || selectedSite?.networkName || selectedSite?.id }}</span>
          <small>{{ siteDetail.locationDescription || siteDetail.address || "已获取官方网点详情，使用权益时将按该网点提交" }}</small>
        </div>
        <p v-else class="hint">先加载地区，再选择地区和城市查询网点。网点编号由官方接口返回，使用时无需手动填写。</p>
      </article>

      <article class="panel use-panel">
        <div class="panel-heading">
          <div>
            <span class="panel-kicker">STEP 3</span>
            <h2>安全校验与使用</h2>
          </div>
          <span :class="['flow-badge', flowReady ? 'ready' : 'pending']">{{ flowStatus }}</span>
        </div>

        <div class="selection-summary">
          <div><span>权益</span><strong>{{ activityLabel }}</strong></div>
          <div><span>商品</span><strong>{{ skuLabel }}</strong></div>
          <div><span>网点</span><strong>{{ selectedSite?.networkName || selectedSite?.id || "未选择" }}</strong></div>
        </div>

        <label class="wide-field product-choice">
          <span>供应商与商品</span>
          <select v-model="selectedOptionKey" :disabled="!supplierOptions.length">
            <option value="">请选择供应商商品</option>
            <option v-for="option in supplierOptions" :key="option.key" :value="option.key">
              {{ option.label }}
            </option>
          </select>
        </label>

        <div class="location-row">
          <span class="location-state">{{ location.longitude && location.latitude ? `已获取当前位置（${location.longitude}, ${location.latitude}）` : "使用权益前将自动获取当前位置" }}</span>
          <button class="secondary-btn locate-btn" type="button" @click="locateUser">重新定位</button>
        </div>

        <div class="action-row">
          <button class="secondary-btn" type="button" :disabled="checkingSecondary || !accessToken" @click="checkSecondary">
            {{ checkingSecondary ? "检查中…" : "检查安全验证" }}
          </button>
          <button class="primary-btn" type="button" :disabled="usingRights || !canUse" @click="useRightsNow">
            {{ usingRights ? "提交中…" : "确认使用权益" }}
          </button>
        </div>

        <div v-if="needsSecurity" class="security-box">
          <div class="security-heading">
            <strong>需要二次安全验证</strong>
            <small>请在官方验证码组件中完成图形验证后，将票据和随机串填入此处。</small>
          </div>
          <div class="field-grid">
            <label class="wide-field"><span>ticket</span><input v-model.trim="security.ticket" autocomplete="off" /></label>
            <label><span>randstr</span><input v-model.trim="security.randstr" autocomplete="off" /></label>
            <button class="secondary-btn" type="button" :disabled="captchaChecking" @click="checkCaptcha">
              {{ captchaChecking ? "校验中…" : "校验图形验证码" }}
            </button>
          </div>
          <div class="sms-row">
            <input v-model.trim="security.smsCode" maxlength="8" inputmode="numeric" placeholder="短信验证码" />
            <button class="secondary-btn" type="button" :disabled="smsSending || smsCountdown > 0 || !captchaPassed" @click="sendSecuritySms">
              {{ smsCountdown ? `${smsCountdown}s 后重发` : smsSending ? "发送中…" : "发送短信验证码" }}
            </button>
            <button class="secondary-btn" type="button" :disabled="smsVerifying || !security.smsCode || !captchaPassed" @click="verifySecuritySms">
              {{ smsVerifying ? "校验中…" : "校验短信" }}
            </button>
          </div>
          <span :class="['security-state', captchaPassed && smsPassed ? 'ready' : 'muted']">
            {{ securityText }}
          </span>
        </div>
        <p class="risk-note">位置校验、二次确认、图形验证码和短信验证码均由官方接口决定；本工具不绕过任何安全校验。</p>
      </article>
    </section>

    <section v-if="lastResult" class="result-panel" :class="lastResult.success ? 'success' : 'failed'">
      <strong>{{ lastResult.success ? "权益使用请求已提交" : "权益使用失败" }}</strong>
      <span>{{ lastResult.message }}</span>
      <code v-if="lastResult.code">业务码：{{ lastResult.code }}</code>
    </section>

    <div v-if="loginOpen" class="login-mask" @click.self="closeLogin">
      <section class="login-dialog" role="dialog" aria-modal="true" aria-label="休息室登录">
        <div class="login-dialog-head">
          <div><span class="panel-kicker">LOUNGE LOGIN</span><h2>休息室独立登录</h2></div>
          <button type="button" class="dialog-close" @click="closeLogin">×</button>
        </div>
        <p class="hint">休息室使用独立会话。主页面登录状态不会自动替代休息室登录。</p>
        <label><span>手机号</span><input v-model.trim="loginForm.phone" type="tel" maxlength="11" inputmode="numeric" autocomplete="tel" placeholder="请输入中国移动手机号" /></label>
        <div class="sms-login-row">
          <input v-model.trim="loginForm.smsCode" type="text" maxlength="6" inputmode="numeric" autocomplete="one-time-code" placeholder="短信验证码" />
          <button class="secondary-btn" type="button" :disabled="loginSending || loginCountdown > 0 || !/^1[3-9]\\d{9}$/.test(loginForm.phone)" @click="sendLoginSms">{{ loginCountdown ? `${loginCountdown}s 后重发` : loginSending ? "发送中…" : "发送验证码" }}</button>
        </div>
        <button class="primary-btn login-submit" type="button" :disabled="loginSubmitting || !/^1[3-9]\\d{9}$/.test(loginForm.phone) || !/^\\d{6}$/.test(loginForm.smsCode)" @click="submitLoungeLogin">{{ loginSubmitting ? "登录中…" : "登录休息室" }}</button>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { message } from "ant-design-vue";
import {
  checkLoungeSession,
  checkLoungePosition,
  fetchLoungeGoods,
  fetchLoungeRights,
  fetchLoungeSecondary,
  fetchLoungeSites,
  fetchLoungeUsed,
  sendLoungeSms,
  useLounge,
  verifyLoungeCaptcha,
  verifyLoungeSms,
  sendLoungeLoginSms,
  loungeLogin,
  fetchLoungeRecommended,
  fetchLoungeRegions,
  fetchLoungeOutlets,
  fetchLoungeSiteDetail,
  LoungeActivity,
  LoungeSite,
} from "@/services/auth";

interface StoredAccount {
  id: number;
  phone?: string;
  profile?: Record<string, any> | null;
  cookies?: Record<string, string>[];
  loungeCookies?: Record<string, string>[];
}

const STORAGE_KEY = "qqt-login-accounts";
const accounts = ref<StoredAccount[]>([]);
const selectedAccountId = ref<number | null>(null);
const sessionState = ref<"unknown" | "checking" | "valid" | "invalid">("unknown");
const activities = ref<LoungeActivity[]>([]);
const selectedActivity = ref<LoungeActivity | null>(null);
const sites = ref<LoungeSite[]>([]);
const selectedSite = ref<LoungeSite | null>(null);
const siteDetail = ref<any>(null);
const provinceOptions = ref<Array<{ value: string; label: string }>>([]);
const cityOptions = ref<Array<{ value: string; label: string }>>([]);
const selectedOptionKey = ref("");
const goods = ref<any[]>([]);
const usedInfo = ref<any>(null);
const loadingRights = ref(false);
const loadingSites = ref(false);
const loadingRegions = ref(false);
const checkingSecondary = ref(false);
const usingRights = ref(false);
const captchaChecking = ref(false);
const smsSending = ref(false);
const smsVerifying = ref(false);
const smsCountdown = ref(0);
const captchaPassed = ref(false);
const smsPassed = ref(false);
const secondaryChecked = ref(false);
const secondaryRequired = ref(false);
const lastResult = ref<{ success: boolean; message: string; code?: string }>();
let smsTimer: number | undefined;
let loginTimer: number | undefined;
const loginOpen = ref(false);
const loginNewAccount = ref(false);
const loginSending = ref(false);
const loginSubmitting = ref(false);
const loginCountdown = ref(0);
const loginForm = reactive({ phone: "", smsCode: "" });
const pendingLoginCookies = ref<Record<string, string>[]>([]);

const siteForm = reactive({ siteType: "1001", provinceCode: "", cityCode: "", networkName: "" });
const location = reactive({ longitude: "", latitude: "" });
const security = reactive({ ticket: "", randstr: "", smsCode: "" });

const selectedAccount = computed(() => accounts.value.find((item) => item.id === selectedAccountId.value));
const COOKIE_ATTRIBUTES = new Set(["path", "expires", "max-age", "domain", "secure", "httponly", "samesite"]);
function accountCookieHeader(account?: StoredAccount) {
  return cookieRecordsHeader(account?.loungeCookies || []);
}
function cookieRecordsHeader(records: Record<string, string>[]) {
  const pairs: string[] = [];
  for (const cookieRecord of records) {
    for (const [key, value] of Object.entries(cookieRecord || {})) {
      if (!value || COOKIE_ATTRIBUTES.has(key.toLowerCase())) continue;
      if (!pairs.some((item) => item.startsWith(`${key}=`))) pairs.push(`${key}=${value}`);
    }
  }
  return pairs.join("; ");
}
const accessToken = computed(() => {
  return accountCookieHeader(selectedAccount.value);
});
const sessionLabel = computed(() => {
  if (!accessToken.value) return "请先在移动版或桌面版登录";
  if (sessionState.value === "checking") return "正在校验休息室会话…";
  if (sessionState.value === "invalid") return "休息室会话已失效，请重新登录";
  if (sessionState.value === "valid") return "休息室会话有效";
  return "等待校验休息室会话";
});
const activityLabel = computed(() => {
  if (!selectedActivity.value) return "未选择";
  return selectedActivity.value.title === "airport" ? "机场休息室" : selectedActivity.value.title === "train" ? "高铁休息室" : selectedActivity.value.title;
});
const supplierOptions = computed(() => {
  const options: Array<{ key: string; supplierId: number; skuId: string; label: string }> = [];
  for (const supplier of selectedActivity.value?.supplierInfos || []) {
    for (const sku of supplier.goodsInfoList || []) {
      options.push({
        key: `${supplier.supplierId}:${sku.skuId}`,
        supplierId: Number(supplier.supplierId),
        skuId: String(sku.skuId),
        label: `${supplier.title || supplier.supplierCode || `供应商 ${supplier.supplierId}`} · ${sku.title || sku.skuId}`,
      });
    }
  }
  return options;
});
const selectedOption = computed(() => supplierOptions.value.find((item) => item.key === selectedOptionKey.value) || supplierOptions.value[0]);
const selectedSku = computed(() => selectedOption.value ? { skuId: selectedOption.value.skuId, title: selectedOption.value.label } : undefined);
const skuLabel = computed(() => selectedOption.value?.label || "未选择");
const needsSecurity = computed(() => secondaryRequired.value);
const flowReady = computed(() => Boolean(accessToken.value && selectedActivity.value && selectedSite.value && secondaryChecked.value));
const canUse = computed(() => {
  return Boolean(flowReady.value && location.longitude && location.latitude && (!secondaryRequired.value || (captchaPassed.value && smsPassed.value)));
});
const flowStatus = computed(() => {
  if (!accessToken.value) return "等待登录";
  if (!selectedActivity.value || !selectedSite.value) return "选择权益和网点";
  if (!secondaryChecked.value) return "待安全检查";
  if (secondaryRequired.value && (!captchaPassed.value || !smsPassed.value)) return "待完成验证";
  return "可以提交";
});
const securityText = computed(() => {
  if (smsPassed.value) return "安全验证已通过";
  if (captchaPassed.value) return "图形验证码已通过，请继续校验短信";
  return "尚未完成安全验证";
});

function accountLabel(account: StoredAccount) {
  const phone = account.profile?.phone || account.phone || `账号 ${account.id}`;
  const state = account.loungeCookies?.length ? " · 休息室已登录" : " · 休息室未登录";
  return `${phone}${account.profile?.levelName ? ` · ${account.profile.levelName}` : ""}${state}`;
}

function extractToken(value: any) {
  if (!value) return "";
  if (typeof value === "object") return value.access_token || "";
  const text = String(value);
  const item = text.split(";").map((part) => part.trim()).find((part) => part.toLowerCase().startsWith("access_token="));
  return item ? item.slice(item.indexOf("=") + 1) : text;
}

function unwrap(response: any) {
  const outer = response?.data ?? response;
  return outer?.data?.data ?? outer?.data ?? outer;
}

function responseMessage(response: any, fallback: string) {
  const outer = response?.data ?? response;
  return outer?.data?.message || outer?.data?.msg || outer?.message || outer?.msg || fallback;
}

function remainingFree(activity: LoungeActivity) {
  return Number(activity.remainingFreeNum ?? activity.remainFreeNum ?? activity.remainingFreeCount ?? 0);
}

async function validateSession() {
  if (!accessToken.value) {
    sessionState.value = "unknown";
    return false;
  }
  sessionState.value = "checking";
  try {
    const resp = await checkLoungeSession(accessToken.value);
    const data = unwrap(resp);
    const valid = String(data?.status ?? resp.data?.status ?? "") === "1";
    sessionState.value = valid ? "valid" : "invalid";
    if (!valid) resetSessionState();
    return valid;
  } catch {
    sessionState.value = "invalid";
    resetSessionState();
    return false;
  }
}

function resetSessionState() {
  activities.value = [];
  selectedActivity.value = null;
  selectedOptionKey.value = "";
  sites.value = [];
  selectedSite.value = null;
  goods.value = [];
  usedInfo.value = null;
  secondaryChecked.value = false;
  secondaryRequired.value = false;
  captchaPassed.value = false;
  smsPassed.value = false;
  lastResult.value = undefined;
}

function asArray(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    for (const key of ["list", "data", "rows", "records", "result", "items", "siteList", "dotDetailList", "outletList", "provinceList", "cityList"]) {
      if (Array.isArray(value[key])) return value[key];
    }
  }
  return [];
}

function normalizeOption(item: any) {
  if (typeof item === "string" || typeof item === "number") return { value: String(item), label: String(item) };
  const value = item?.value ?? item?.code ?? item?.provinceCode ?? item?.cityCode ?? item?.id ?? item?.areaCode;
  const label = item?.label ?? item?.name ?? item?.provinceName ?? item?.cityName ?? item?.areaName ?? value;
  return value === undefined ? null : { value: String(value), label: String(label) };
}

function normalizeOptions(data: any, keys: string[]) {
  for (const key of keys) {
    const list = asArray(data?.[key]);
    if (list.length) return list.map(normalizeOption).filter(Boolean) as Array<{ value: string; label: string }>;
  }
  return [];
}

function normalizeSites(data: any): LoungeSite[] {
  const list = asArray(data?.dotDetailList || data?.siteList || data?.outletList || data?.sites || data);
  return list.map((item: any, index) => ({
    ...item,
    id: String(item?.id ?? item?.siteCode ?? item?.networkId ?? item?.networkCode ?? item?.code ?? index),
    networkName: item?.networkName ?? item?.siteName ?? item?.name ?? item?.outletName,
    serviceTime: item?.serviceTime ?? item?.businessHours ?? item?.openTime,
    locationDescription: item?.locationDescription ?? item?.address ?? item?.detailAddress,
    siteType: Number(item?.siteType || siteForm.siteType),
  }));
}

function persistLoungeAccount() {
  try {
    const current = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    const updated = Array.isArray(current) ? [...current] : [];
    const account = selectedAccount.value;
    const serialized = account
      ? { id: account.id, phone: account.phone, profile: account.profile, cookies: account.cookies || [], loungeCookies: account.loungeCookies || [] }
      : null;
    const index = updated.findIndex((item: any) => item.id === selectedAccountId.value);
    if (serialized && index >= 0) updated[index] = { ...updated[index], ...serialized };
    else if (serialized) updated.push(serialized);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  } catch (error) {
    console.warn("[lounge-storage] persist error", error);
  }
}

function closeLogin() {
  loginOpen.value = false;
  loginForm.smsCode = "";
}

async function sendLoginSms() {
  if (!/^1[3-9]\d{9}$/.test(loginForm.phone)) return message.warning("请输入有效的中国移动手机号");
  loginSending.value = true;
  try {
    const resp = await sendLoungeLoginSms(loginForm.phone);
    if (String(resp.data?.status) !== "1") throw new Error(responseMessage(resp, "验证码发送失败"));
    pendingLoginCookies.value = Array.isArray(resp.data?.cookies) ? resp.data.cookies : [];
    loginCountdown.value = 60;
    window.clearInterval(loginTimer);
    loginTimer = window.setInterval(() => {
      loginCountdown.value -= 1;
      if (loginCountdown.value <= 0) window.clearInterval(loginTimer);
    }, 1000);
    message.success("休息室验证码已发送");
  } catch (error: any) {
    message.error(error?.response?.data?.msg || error?.message || "验证码发送失败");
  } finally {
    loginSending.value = false;
  }
}

async function submitLoungeLogin() {
  if (loginNewAccount.value || !selectedAccount.value) {
    const newId = accounts.value.length ? Math.max(...accounts.value.map((item) => item.id)) + 1 : 1;
    accounts.value.push({ id: newId, phone: loginForm.phone, profile: null, cookies: [], loungeCookies: [] });
    selectedAccountId.value = newId;
  }
  loginSubmitting.value = true;
  try {
    const resp = await loungeLogin(loginForm.phone, loginForm.smsCode, cookieRecordsHeader(pendingLoginCookies.value));
    if (String(resp.data?.status) !== "1") throw new Error(responseMessage(resp, "休息室登录失败"));
    const account = selectedAccount.value;
    if (!account) throw new Error("未找到当前账号");
    account.phone = loginForm.phone;
    const merged = [...pendingLoginCookies.value, ...(Array.isArray(resp.data?.cookies) ? resp.data.cookies : [])];
    account.loungeCookies = merged.filter((item, index, list) => {
      const key = Object.keys(item || {}).find((name) => !COOKIE_ATTRIBUTES.has(name.toLowerCase()));
      return key && list.findIndex((candidate) => candidate[key] === item[key]) === index;
    });
    pendingLoginCookies.value = [];
    persistLoungeAccount();
    closeLogin();
    resetSessionState();
    await validateSession();
    message.success("休息室登录成功");
  } catch (error: any) {
    message.error(error?.response?.data?.msg || error?.message || "休息室登录失败");
  } finally {
    loginSubmitting.value = false;
  }
}

async function handleAccountChange() {
  resetSessionState();
  sessionState.value = "unknown";
  await validateSession();
  if (accessToken.value) await loadRegions();
}

function openLogin(addAccount = false) {
  loginNewAccount.value = addAccount;
  if (addAccount) {
    loginForm.phone = "";
  } else {
    loginForm.phone = selectedAccount.value?.profile?.phone || selectedAccount.value?.phone || "";
  }
  loginForm.smsCode = "";
  loginOpen.value = true;
}

async function loadRights() {
  if (!accessToken.value) return message.warning("请先在移动版或桌面版登录");
  if (!(await validateSession())) return message.error("休息室会话已失效，请重新登录");
  loadingRights.value = true;
  try {
    const [rightsResp, usedResp] = await Promise.all([
      fetchLoungeRights(accessToken.value),
      fetchLoungeUsed(accessToken.value),
    ]);
    const data = unwrap(rightsResp);
    const list = Array.isArray(data?.activities) ? data.activities : [];
    activities.value = list;
    usedInfo.value = unwrap(usedResp);
    if (!list.length) message.warning(responseMessage(rightsResp, "暂无可用休息室权益"));
    else {
      selectedActivity.value = list.find((item: LoungeActivity) => remainingFree(item) > 0) || list[0];
      selectedOptionKey.value = supplierOptions.value[0]?.key || "";
      await loadGoodsForSelected();
      message.success("休息室权益已刷新");
    }
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "休息室权益查询失败");
  } finally {
    loadingRights.value = false;
  }
}

async function loadGoodsForSelected() {
  if (!selectedActivity.value || !accessToken.value) return;
  try {
    const resp = await fetchLoungeGoods(selectedActivity.value.actId, accessToken.value);
    const data = unwrap(resp);
    goods.value = Array.isArray(data) ? data : [];
  } catch (error) {
    console.warn("[lounge-goods]", error);
  }
}

async function selectActivity(activity: LoungeActivity) {
  selectedActivity.value = activity;
  selectedOptionKey.value = supplierOptions.value[0]?.key || "";
  selectedSite.value = null;
  secondaryChecked.value = false;
  secondaryRequired.value = false;
  captchaPassed.value = false;
  smsPassed.value = false;
  await loadGoodsForSelected();
}

function clearSites() {
  sites.value = [];
  selectedSite.value = null;
  siteDetail.value = null;
}

async function selectSite(site: LoungeSite) {
  selectedSite.value = site;
  siteDetail.value = null;
  if (!accessToken.value) return;
  try {
    const resp = await fetchLoungeSiteDetail({ siteCode: site.id, siteType: siteForm.siteType }, accessToken.value);
    const data = unwrap(resp);
    siteDetail.value = { ...site, ...(data?.siteInfo || data?.site || data || {}) };
  } catch (error) {
    console.warn("[lounge-site-detail]", error);
  }
}

async function handleProvinceChange() {
  siteForm.cityCode = "";
  clearSites();
  if (siteForm.provinceCode) await loadRegions();
}

async function loadRegions() {
  if (!accessToken.value) return message.warning("请先登录休息室");
  loadingRegions.value = true;
  try {
    const resp = await fetchLoungeRegions({
      siteType: siteForm.siteType,
      provinceCode: siteForm.provinceCode,
      cityCode: siteForm.cityCode,
    }, accessToken.value);
    const data = unwrap(resp);
    const nextProvinces = normalizeOptions(data, ["provinceList", "provinces", "areaList", "regionList"]);
    const nextCities = normalizeOptions(data, ["cityList", "cities"]);
    if (nextProvinces.length) provinceOptions.value = nextProvinces;
    if (nextCities.length) cityOptions.value = nextCities;
    if (!nextProvinces.length && !nextCities.length) {
      const derived = normalizeSites(data);
      const provinces = derived.map((item: any) => normalizeOption({ code: item.provinceCode, name: item.provinceName })).filter(Boolean) as Array<{ value: string; label: string }>;
      if (provinces.length) provinceOptions.value = Array.from(new Map(provinces.map((item) => [item.value, item])).values());
    }
    if (!provinceOptions.value.length) message.info("官方未返回可选地区，请先查询推荐网点");
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "地区查询失败");
  } finally {
    loadingRegions.value = false;
  }
}

async function loadSites() {
  if (!accessToken.value) return message.warning("请先登录");
  loadingSites.value = true;
  try {
    const payload = { siteType: siteForm.siteType, provinceCode: siteForm.provinceCode, cityCode: siteForm.cityCode, networkName: siteForm.networkName };
    const resp = await fetchLoungeOutlets(payload, accessToken.value);
    let data = unwrap(resp);
    sites.value = normalizeSites(data);
    if (!sites.value.length) {
      const recommended = await fetchLoungeRecommended(payload, accessToken.value);
      data = unwrap(recommended);
      sites.value = normalizeSites(data);
    }
    if (!sites.value.length && siteForm.networkName) {
      const fallback = await fetchLoungeSites({ siteType: siteForm.siteType, networkName: siteForm.networkName }, accessToken.value);
      sites.value = normalizeSites(unwrap(fallback));
    }
    selectedSite.value = sites.value[0] || null;
    if (!sites.value.length) message.warning(responseMessage(resp, "没有查询到网点"));
    else {
      message.success(`找到 ${sites.value.length} 个网点`);
      if (selectedSite.value) void selectSite(selectedSite.value);
      if (!location.longitude || !location.latitude) locateUser();
    }
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "休息室网点查询失败");
  } finally {
    loadingSites.value = false;
  }
}

function locateUser(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      message.warning("当前浏览器不支持定位");
      reject(new Error("当前浏览器不支持定位"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        location.longitude = String(position.coords.longitude);
        location.latitude = String(position.coords.latitude);
        message.success("已获取当前位置");
        resolve();
      },
      () => {
        message.warning("定位失败，请允许浏览器定位后重试");
        reject(new Error("定位失败，请允许浏览器定位后重试"));
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
    );
  });
}

async function checkSecondary() {
  if (!accessToken.value) return message.warning("请先登录");
  checkingSecondary.value = true;
  try {
    const resp = await fetchLoungeSecondary(accessToken.value);
    const data = unwrap(resp);
    secondaryRequired.value = String(data?.confirmStatus ?? "0") === "1";
    secondaryChecked.value = true;
    if (secondaryRequired.value) message.info("当前账号需要完成图形验证码和短信验证");
    else message.success("当前账号无需二次验证");
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "安全校验状态查询失败");
  } finally {
    checkingSecondary.value = false;
  }
}

async function checkCaptcha() {
  if (!security.ticket || !security.randstr) return message.warning("请填写 ticket 和 randstr");
  captchaChecking.value = true;
  try {
    const resp = await verifyLoungeCaptcha({ ticket: security.ticket, randstr: security.randstr }, accessToken.value);
    const data = resp.data;
    captchaPassed.value = String(data?.status) === "1";
    if (captchaPassed.value) message.success("图形验证码校验通过");
    else message.error(responseMessage(resp, "图形验证码校验未通过"));
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "图形验证码校验失败");
  } finally {
    captchaChecking.value = false;
  }
}

async function sendSecuritySms() {
  if (!captchaPassed.value) return message.warning("请先校验图形验证码");
  smsSending.value = true;
  try {
    const resp = await sendLoungeSms(accessToken.value);
    if (String(resp.data?.status) !== "1") throw new Error(responseMessage(resp, "短信发送失败"));
    smsCountdown.value = 60;
    window.clearInterval(smsTimer);
    smsTimer = window.setInterval(() => {
      smsCountdown.value -= 1;
      if (smsCountdown.value <= 0) window.clearInterval(smsTimer);
    }, 1000);
    message.success("休息室验证码已发送");
  } catch (error: any) {
    message.error(error?.response?.data?.msg || error?.message || "休息室验证码发送失败");
  } finally {
    smsSending.value = false;
  }
}

async function verifySecuritySms() {
  smsVerifying.value = true;
  try {
    const resp = await verifyLoungeSms(security.smsCode, accessToken.value);
    smsPassed.value = String(resp.data?.status) === "1";
    if (smsPassed.value) message.success("短信验证通过");
    else message.error(responseMessage(resp, "短信验证码错误"));
  } catch (error: any) {
    message.error(error?.response?.data?.msg || "短信验证码校验失败");
  } finally {
    smsVerifying.value = false;
  }
}

async function useRightsNow() {
  if (!selectedActivity.value || !selectedSite.value || !selectedSku.value) return message.warning("请先选择权益、商品和网点");
  if (!secondaryChecked.value) return message.warning("请先检查安全验证状态");
  if (secondaryRequired.value && (!captchaPassed.value || !smsPassed.value)) return message.warning("请先完成二次安全验证");
  usingRights.value = true;
  try {
    if (!location.longitude || !location.latitude) await locateUser();
    const positionResp = await checkLoungePosition({
      siteCode: selectedSite.value.id,
      longitude: Number(location.longitude),
      latitude: Number(location.latitude),
    }, accessToken.value);
    const position = unwrap(positionResp);
    if (String(position?.confirmStatus ?? "1") !== "0") {
      throw new Error(responseMessage(positionResp, "当前位置未通过网点校验"));
    }
    const supplier = selectedOption.value;
    const payload = {
      actId: selectedActivity.value.actId,
      supplierId: supplier?.supplierId,
      networkId: selectedSite.value.id,
      skuId: selectedOption.value.skuId,
      usageNums: 1,
      airportLounge: siteForm.siteType === "1001" ? "1" : "0",
      purchaseFlag: 0,
    };
    const resp = await useLounge(payload, accessToken.value);
    const outer = resp.data;
    const inner = outer?.data || {};
    const success = String(outer?.status) === "1" && String(inner?.code ?? "0") === "0";
    const msg = inner?.message || outer?.msg || (success ? "使用请求已提交" : "官方接口未返回成功");
    lastResult.value = { success, message: msg, code: inner?.code };
    success ? message.success(msg) : message.error(msg);
  } catch (error: any) {
    const msg = error?.response?.data?.msg || error?.message || "休息室权益使用失败";
    lastResult.value = { success: false, message: msg };
    message.error(msg);
  } finally {
    usingRights.value = false;
  }
}

onMounted(() => {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    accounts.value = Array.isArray(parsed) ? parsed : [];
    const first = accounts.value.find((account) => account.loungeCookies?.length) || accounts.value[0];
    selectedAccountId.value = first?.id ?? null;
    void validateSession().then((valid) => {
      if (valid) void loadRegions();
    });
  } catch {
    accounts.value = [];
  }
});
</script>

<style scoped>
.lounge-page { min-height: 100%; padding: 28px clamp(16px, 4vw, 56px) 56px; background: radial-gradient(circle at top right, rgba(255, 224, 166, .35), transparent 42%), #fbfaf7; color: #2d2b28; }
.lounge-hero { display: flex; justify-content: space-between; gap: 24px; align-items: flex-end; margin: 0 auto 22px; max-width: 1240px; }
.eyebrow, .panel-kicker { margin: 0 0 6px; font-size: 11px; letter-spacing: .16em; color: #b38648; font-weight: 700; }
.lounge-hero h1 { margin: 0; font-size: clamp(26px, 4vw, 42px); letter-spacing: -.04em; }
.lounge-hero p:not(.eyebrow) { margin: 8px 0 0; color: #776f64; }
.session-card { min-width: 270px; padding: 15px; border: 1px solid #eadcc8; border-radius: 18px; background: rgba(255,255,255,.78); box-shadow: 0 12px 28px rgba(125, 92, 45, .08); }
.session-card label, label span { display: block; margin-bottom: 6px; font-size: 12px; color: #82786b; }
select, input { width: 100%; min-height: 36px; border: 1px solid #e7d8c1; border-radius: 10px; padding: 8px 10px; background: #fff; color: inherit; outline: none; }
select:focus, input:focus { border-color: #d3a85e; box-shadow: 0 0 0 3px rgba(211,168,94,.14); }
.session-state, .security-state { display: block; margin-top: 8px; font-size: 12px; }
.ready { color: #25855d; } .invalid { color: #b24e3e; } .muted { color: #9a9185; }
.session-actions { display: flex; gap: 8px; margin-top: 12px; }
.session-actions button { min-height: 32px; border-radius: 999px; padding: 0 12px; cursor: pointer; font-size: 12px; font-weight: 700; transition: transform 160ms ease-out, background 160ms ease-out; }
.session-actions button:active { transform: scale(.97); }
.session-login-btn { border: 0; background: linear-gradient(100deg, #d69b48, #b87536); color: #fff; box-shadow: 0 6px 14px rgba(184,117,54,.18); }
.session-add-btn { border: 1px solid #e7d8c1; background: #fffaf2; color: #815d31; }
.workspace-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; max-width: 1240px; margin: 0 auto; }
.panel { padding: 20px; border: 1px solid #eadfce; border-radius: 20px; background: rgba(255,255,255,.86); box-shadow: 0 14px 34px rgba(96, 74, 42, .07); }
.use-panel { grid-column: 1 / -1; }
.panel-heading { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin-bottom: 16px; }
.panel-heading h2 { margin: 0; font-size: 20px; letter-spacing: -.025em; }
.primary-btn, .secondary-btn { min-height: 36px; border: 0; border-radius: 999px; padding: 0 15px; font-weight: 700; cursor: pointer; transition: transform .2s ease, opacity .2s ease; }
.primary-btn { background: linear-gradient(100deg, #d69b48, #b87536); color: #fff; box-shadow: 0 8px 18px rgba(184,117,54,.2); }
.secondary-btn { background: #f2e8d8; color: #815d31; }
.primary-btn:hover:not(:disabled), .secondary-btn:hover:not(:disabled) { transform: translateY(-1px); }
button:disabled { opacity: .48; cursor: not-allowed; transform: none !important; }
.hint, .empty-state, .risk-note { color: #8f8679; font-size: 12px; line-height: 1.7; }
.activity-list, .site-list { display: grid; gap: 9px; }
.activity-card, .site-card { display: flex; align-items: center; gap: 12px; width: 100%; text-align: left; border: 1px solid #eee2d0; border-radius: 14px; padding: 12px; background: #fff; cursor: pointer; transition: border-color .2s ease, transform .2s ease, box-shadow .2s ease; }
.activity-card:hover, .activity-card.active, .site-card:hover, .site-card.active { border-color: #d3a85e; box-shadow: 0 7px 16px rgba(166,123,55,.1); transform: translateY(-1px); }
.activity-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 12px; background: #fbecd2; color: #a8712f; font-size: 17px; }
.activity-copy, .site-card > span:first-child { display: grid; gap: 3px; flex: 1; }
.activity-copy strong, .site-card strong { font-size: 14px; } .activity-copy small, .site-card small { color: #918779; font-size: 11px; }
.quota { white-space: nowrap; font-size: 12px; font-weight: 700; } .quota.available { color: #25855d; } .quota.used { color: #b17a66; }
.used-note { margin-top: 13px; color: #918779; font-size: 12px; }
.field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; } .wide-field { grid-column: 1 / -1; }
.site-list { margin-top: 14px; max-height: 250px; overflow: auto; } .site-check { color: #a36d32; font-size: 12px; }
.site-detail { display: grid; gap: 4px; margin-top: 12px; padding: 12px 14px; border-radius: 12px; background: #f8f1e6; color: #6f5737; }
.site-detail span { font-size: 13px; font-weight: 700; }
.site-detail small { color: #96846d; font-size: 11px; line-height: 1.5; }
.selection-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
.selection-summary div { padding: 11px 13px; border-radius: 12px; background: #fbf5eb; } .selection-summary span { display:block; color:#9a8d7a; font-size:11px; } .selection-summary strong { display:block; margin-top: 4px; font-size:13px; }
.location-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: end; } .locate-btn { min-height: 36px; }
.site-query-actions { display: flex; justify-content: flex-end; gap: 8px; }
.location-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 14px; padding: 10px 12px; border-radius: 12px; background: #fbf5eb; }
.location-state { color: #8f806b; font-size: 12px; }
.action-row { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }
.security-box { margin-top: 16px; padding: 15px; border: 1px dashed #e3c99c; border-radius: 15px; background: #fffaf2; }
.security-heading { display: grid; gap: 3px; margin-bottom: 12px; } .security-heading small { color: #928474; font-size: 11px; }
.sms-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; margin-top: 12px; }
.flow-badge { padding: 5px 10px; border-radius: 999px; font-size: 11px; } .flow-badge.ready { background: #e4f5ec; } .flow-badge.pending { background: #f3eadc; color: #8d7653; }
.result-panel { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; max-width: 1240px; margin: 16px auto 0; padding: 14px 18px; border-radius: 14px; } .result-panel.success { background: #e7f6ed; color:#25784f; } .result-panel.failed { background: #fff0ed; color:#a84d3d; } .result-panel span { font-size: 13px; } .result-panel code { font-size: 11px; }
.login-mask { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; padding: 18px; background: rgba(48, 38, 26, .34); backdrop-filter: blur(10px); }
.login-dialog { width: min(440px, 100%); padding: 22px; border: 1px solid rgba(255,255,255,.75); border-radius: 22px; background: rgba(255,255,255,.96); box-shadow: 0 24px 70px rgba(53, 36, 17, .25); }
.login-dialog-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.login-dialog-head h2 { margin: 0; font-size: 22px; letter-spacing: -.03em; }
.dialog-close { width: 32px; height: 32px; border: 0; border-radius: 50%; background: #f4ecdf; color: #795c39; font-size: 24px; line-height: 1; cursor: pointer; }
.sms-login-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; margin-top: 12px; }
.login-submit { width: 100%; margin-top: 16px; }
@media (max-width: 860px) { .lounge-hero { flex-direction: column; align-items: stretch; } .session-card { min-width: 0; } .workspace-grid { grid-template-columns: 1fr; } .use-panel { grid-column: auto; } .selection-summary, .location-grid { grid-template-columns: 1fr; } .sms-row { grid-template-columns: 1fr; } .action-row { flex-direction: column-reverse; } .action-row button { width: 100%; } }
</style>
