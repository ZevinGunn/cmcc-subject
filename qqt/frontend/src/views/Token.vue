<template>
  <div class="page">
    <div class="page-inner">
      <!-- 顶部操作栏：标题与全局设置入口 -->
      <header class="page-header">
        <div class="header-actions">
          <a-dropdown :trigger="['click']">
            <button class="settings-btn" type="button">
              <span class="settings-icon">⚙️</span>
            </button>
            <template #overlay>
              <a-menu class="settings-menu">
                <a-menu-item key="add" @click="addAccount()">
                  新增账号
                </a-menu-item>
                <a-menu-item key="logs" @click="toggleLogs">
                  {{ showLogs ? "隐藏日志" : "查看日志" }}
                </a-menu-item>
                <a-menu-item key="copyTokens" @click="copyAllTokens">
                  一键复制 Token
                </a-menu-item>
                <a-menu-item key="clearCache" @click="clearCache">
                  清除缓存
                </a-menu-item>
                <a-menu-item key="clearLogs" @click="clearLogs">
                  清除领取日志
                </a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
        </div>
      </header>

      <!-- 账号卡片列表：容纳所有登录账户的操作面板 -->
      <div class="card-list">
        <section
          v-for="(account, index) in accounts"
          :key="account.id"
          class="login-card"
        >
          <!-- 登录模式控制：短信/令牌切换与状态提示 -->
          <div class="row row-control">
            <div class="cell control-left">
              <template v-if="!account.profile">
                <div class="mode-switch">
                  <button
                    type="button"
                    :class="['mode-btn', account.authMode === 'sms' && 'active']"
                    @click="setAuthMode(account, 'sms')"
                  >
                    短信登录
                  </button>
                  <button
                    type="button"
                    :class="['mode-btn', account.authMode === 'manual' && 'active']"
                    @click="setAuthMode(account, 'manual')"
                  >
                    令牌登录
                  </button>
                </div>
              </template>
              <template v-else>
                <span class="login-status success">登录成功</span>
              </template>
            </div>

            <!-- 移除账号按钮：置于卡片右上 -->
            <button
                v-if="accounts.length > 1"
                type="button"
                class="remove-btn"
                @click="confirmRemoveAccount(account)"
                aria-label="移除账号"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    d="M3.2 4.2h9.6M6.2 3.2h3.6c.3 0 .5.2.6.5l.3 1.5H5.3l.3-1.5c.1-.3.3-.5.6-.5Z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                  />
                  <path
                    d="M5.4 6.2v5.4M8 6.2v5.4m2.6-5.4v5.4m-6.2 0c.1.7.6 1.2 1.3 1.2h4.6c.7 0 1.2-.5 1.3-1.2l.4-5.4H4.4l.4 5.4Z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                  />
                </svg>
              </button>
          </div>
            <!-- 短信登录区域：手机号+验证码输入 -->
            <div
              class="row row-login"
              v-if="!account.profile && account.authMode === 'sms' && account.showLogin"
            >
              <div class="cell">
                <input
                  v-model.trim="account.phone"
                  type="tel"
                  maxlength="11"
                  placeholder="请输入中国移动号码"
                />
              </div>
              <div class="cell">
                <div class="sms-group">
                  <input
                    v-model.trim="account.code"
                    type="text"
                    maxlength="6"
                    placeholder="验证码"
                  />
                  <button
                    type="button"
                    :disabled="account.sending || account.countdown.seconds > 0 || !isPhoneValid(account)"
                    @click="handleSendSms(account)"
                  >
                    <span v-if="account.countdown.seconds > 0">
                      {{ account.countdown.seconds }} 秒
                    </span>
                    <span v-else>发送验证码</span>
                  </button>
                </div>
              </div>
              <div class="cell actions">
                <button
                  type="button"
                  :disabled="!canSubmit(account)"
                  @click="handleLogin(account)"
                >
                  {{ account.loggingIn ? "用户登录中..." : "用户登录" }}
                </button>
              </div>
            </div>

            <!-- 令牌登录提示与输入区 -->
            <span v-if="account.authMode === 'manual' && !account.profile" class="manual-indicator">请输入ACCESS_TOKEN</span>
          <div
              v-if="!account.profile && account.authMode === 'manual'"
              class="cell manual-token-cell"
            >
              <div class="manual-token-box">
                <input
                  v-model.trim="account.manualToken"
                  type="text"
                  placeholder="在此输入Cookies，适用于无法接收验证码的账号"
                />
                <button
                  type="button"
                  :disabled="account.applyingToken || !account.manualToken"
                  @click="handleManualToken(account)"
                >
                  {{ account.applyingToken ? "验证中..." : "登录验证" }}
                </button>
              </div>
            </div>
          <!-- 权益操作区域：类型选择、转赠配置、领取按钮 -->
          <div class="row row-bottom">
            <!-- 登录凭证展示与复制 -->
            <div class="cell token-cell" v-if="getAccessToken(account)">
              <label class="manual-indicator">有效用户令牌TOKEN</label>
              <div class="token-box">
                <input
                  class="token-input"
                  :value="getTokenText(account)"
                  readonly
                  @click="copyToken(account)"
                />
                <button type="button" class="copy-btn" @click="copyToken(account)">
                  复制
                </button>
              </div>
            </div>
            <!-- 用户信息展示 -->
            <div class="cell profile-cell" v-if="account.profile && products.length">
              <label>用户信息</label>
              <div class="profile-grid">
                <span>手机号：{{ account.profile?.phone || "-" }}</span>
                <span>等级：{{ account.profile?.levelName || "-" }}</span>
                <span>省份：{{ account.profile?.province || "-" }}</span>
                <span>加密号：{{ account.profile?.insertionMobile || "-" }}</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <a-modal
      v-model:open="showLogs"
      title="领取日志"
      width="760px"
      :footer="null"
      @cancel="showLogs = false"
    >
      <div v-if="redeemLogs.length" class="log-modal-body">
        <div class="log-header">
          <h3>日志明细</h3>
          <span>共 {{ redeemLogs.length }} 条</span>
        </div>
        <ul class="log-list">
          <li v-for="log in redeemLogs" :key="log.time + log.id">
            <span class="log-time">{{ log.time }}</span>
            <span class="log-phone">{{ log.phone }}</span>
            <span class="log-product">{{ log.productName || "--" }}</span>
            <span
              class="log-status"
              :class="{ success: log.success, fail: !log.success }"
            >
              {{ log.success ? "成功" : "失败" }}
            </span>
            <span class="log-msg">{{ log.msg }}</span>
          </li>
        </ul>
      </div>
      <div v-else class="log-empty">
        暂无领取记录
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
// Vue 组合式 API 基础方法
import { reactive, ref, onMounted } from "vue";
// Ant Design Vue 组件与全局提示
import {
  Dropdown as ADropdown,
  Menu as AMenu,
  message,
  Select as ASelect,
} from "ant-design-vue";
import { filterProductOption } from "@/composables/useProductCatalog";
import { useRedemption } from "@/composables/useRedemption";
import {
  useAccountLogin, watchAccountProfiles, isPhoneValid, canSubmit, getAccessToken, getTokenText,
  formatFamilyMember, handleSendSms,
} from "@/composables/useAccountLogin";
import { useAccountCards } from "@/composables/useAccountCards";
import { useRedeemLogs } from "@/composables/useRedeemLogs";
import { useTokenCopy } from "@/composables/useTokenCopy";

import type { AccountDraft, AccountRow } from "@/types/account";

type AccountState = AccountRow<AccountDraft>;

const accounts = ref<AccountState[]>([]);
const {
  catalog, addAccount, confirmRemoveAccount, restoreAccounts, persistAccounts, clearCachedAccounts,
} = useAccountCards(accounts, {
  lockedByDefault: true,
  createRow: draft => reactive<AccountDraft>(draft),
});

const {
  products, currentPhase, loadingProducts, phaseOptions, filteredProductsByPhase,
  fillMissingSelections, loadProductsByPhase, handlePhaseChange, handleProductChange,
  watchProducts, watchPhase,
} = catalog;
const { redeemLogs, restoreLogs, appendRedeemLog, clearLogs } = useRedeemLogs();
// 是否展示领取日志
const showLogs = ref(false);
// 设置下拉菜单显隐
const menuVisible = ref(false);

// 切换设置菜单
function toggleMenu() {
  menuVisible.value = !menuVisible.value;
}

const {
  loadInitialProfiles, toggleLoginArea, setAuthMode, refreshFamilyMembers, handleTransferToggle,
  handleFamilySelect, handleLogin, handleManualToken,
} = useAccountLogin(persistAccounts, "mobile");

const { canRedeem, handleRedeem, handleBulkRedeem } = useRedemption({
  accounts, products, appendRedeemLog, persistAccounts,
  closeSettingsMenu: () => { menuVisible.value = false; },
  productSource: "default",
});

// 获取全部已登录账号的 token 值，按行拼接
function getAllTokenText() {
  return accounts.value
    .map((account) => getAccessToken(account).trim())
    .filter(Boolean)
    .join("\n");
}

const { copyToken, copyText } = useTokenCopy(persistAccounts, "textarea");

async function copyAllTokens() {
  const tokenText = getAllTokenText();
  if (!tokenText) {
    message.warning("当前没有可复制的 Token");
    return;
  }
  const count = tokenText.split("\n").length;
  await copyText(tokenText, `已复制 ${count} 个 Token`);
}

// 清除所有账号缓存并重置
function clearCache() {
  clearCachedAccounts();
  menuVisible.value = false;
}

// 展示/隐藏领取日志面板
function toggleLogs() {
  showLogs.value = !showLogs.value;
  if (showLogs.value) {
    menuVisible.value = false;
  }
}

onMounted(async () => {
  restoreAccounts();
  restoreLogs();
  await loadProductsByPhase(currentPhase.value);
  fillMissingSelections();
  await loadInitialProfiles(accounts.value);
});

// 权益数据更新时，补齐账号的默认权益
watchProducts();

// 监听 token 变化，自动刷新用户信息与家庭圈
watchAccountProfiles(accounts, refreshFamilyMembers);

watchPhase();

watchAccountProfiles(accounts);
</script>

<style scoped>
.page {
  width: 100%;
  min-height: 100vh;
  box-sizing: border-box;
}

.page-inner {
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  height: 100%;
  padding-bottom: 96px;
}

.page-header {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  margin: 16px 0;
}

.settings-btn {
  border: none;
  font-size: 14px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}

.settings-btn:hover {
  transform: translateY(-1px);
}

.settings-icon {
  font-size: 16px;
}

.redeem-label {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #a0844a;
  white-space: nowrap;
}
.settings-menu {
  display: flex;
  flex-direction: column;
  gap: 10px;
  border-radius: 12px;
  overflow: hidden;
  background: #fff;
  box-shadow: 0 12px 24px rgba(0, 0, 0, 0.1);
  border: 1px solid rgba(235, 209, 168, 0.35);
  padding: 10px;
}
.settings-menu a-menu-item {
  cursor: pointer;
  list-style: none;
  padding: 10px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.2s ease;
}
.settings-menu a-menu-item:hover {
  background: rgba(243, 224, 186, 0.35);
}

.card-list {
  display: grid;
  gap: 14px;
  flex: 1;
  align-content: start;
}

.login-card {
  position: relative;
  padding: 16px 18px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 12px 26px rgba(218, 189, 126, 0.14);
  border: 1px solid rgba(235, 209, 168, 0.25);
  display: grid;
  gap: 12px;
}

.row {
  display: grid;
  gap: 10px;
}

.row-login {
  grid-template-columns: minmax(0, 2fr) minmax(0, 1.2fr) auto;
  align-items: center;
}

.row-control {
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}

.control-left {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.mode-switch {
  display: inline-flex;
  padding: 4px;
  gap: 4px;
}

.mode-btn {
  border: none;
  padding: 4px 12px;
  border-radius: 999px;
  background: transparent;
  color: #9b772e;
  font-size: 12px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease, box-shadow 0.2s ease;
}

.mode-btn.active {
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  color: #704f00;
  box-shadow: 0 6px 14px rgba(231, 198, 124, 0.35);
}

.mode-btn:hover:not(.active) {
  background: rgba(243, 224, 186, 0.6);
}

.manual-indicator {
  font-size: 12px;
  color: #a0844a;
}

.login-status {
  font-size: 12px;
  color: #2f9a5a;
  background: rgba(58, 168, 106, 0.12);
  padding: 4px 10px;
  border-radius: 999px;
}

.row-bottom {
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  align-items: center;
}

.row-bottom .cell:only-child {
  grid-column: 1 / -1;
}

.cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cell input[type="tel"],
.cell input[type="text"] {
  width: 100%;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid #e8d9bb;
  background: #fff;
  font-size: 13px;
  outline: none;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}

.cell input:focus {
  border-color: #ecc77a;
  box-shadow: 0 0 0 2px rgba(238, 205, 134, 0.35);
}

.sms-group {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 108px;
  gap: 8px;
  align-items: center;
}

.sms-group button {
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  color: #704f00;
  font-weight: 600;
  padding: 0 10px;
  height: 32px;
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.sms-group button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.collapse-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: none;
  color: #9b772e;
  font-size: 13px;
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 6px;
  transition: background 0.2s ease;
}

.collapse-btn:hover {
  background: rgba(243, 224, 186, 0.35);
}

.collapse-icon {
  font-size: 12px;
}


.account-label {
  font-size: 12px;
  color: #a0844a;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.actions button {
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  color: #704f00;
  font-weight: 600;
  padding: 0 16px;
  height: 34px;
  cursor: pointer;
  transition: opacity 0.2s ease;
  box-shadow: 0 8px 16px rgba(231, 198, 124, 0.24);
}

.actions button:first-child:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.remove-btn {
  position: absolute;
  right: 0;
  top: 0;
  border: none !important;
  width: 28px !important;
  height: 28px !important;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: none !important;
  background: rgba(244, 219, 173, 0.28) !important;
  color: #704f00 !important;
  border-radius: 8px !important;
  padding: 0 !important;
}

.remove-btn svg {
  width: 14px;
  height: 14px;
}

.token-box {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 110px;
  gap: 8px;
}

.product-select {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
}

.product-select-box {
  width: 100%;
}

.transfer-wrapper {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.transfer-controls {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.transfer-toggle {
  width: 100%;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #a0844a;
}

.transfer-toggle input {
  accent-color: #e5b972;
}

.family-refresh {
  width: 100%;
  border: none;
  border-radius: 999px;
  padding: 0 12px;
  height: 30px;
  background: linear-gradient(90deg, #f7e2a7 0%, #ecc56f 100%);
  color: #704f00;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.2s ease, box-shadow 0.2s ease;
  box-shadow: 0 10px 18px rgba(243, 184, 109, 0.18);
}

.family-refresh:disabled {
  opacity: 0.6;
  cursor: not-allowed;
  box-shadow: none;
}

.family-select {
  width: 100%;
}

.family-tip {
  margin: 0;
  font-size: 11px;
  color: #b19963;
}

.lock-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #a0844a;
  white-space: nowrap;
}

.lock-toggle input {
  accent-color: #e5b972;
}

.redeem-btn {
  width: 100%;
  border: none;
  border-radius: 999px;
  background: linear-gradient(90deg, #ffd7a9 0%, #f4b76c 100%);
  color: #704f00;
  font-weight: 600;
  padding: 0 14px;
  height: 32px;
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
  box-shadow: 0 10px 20px rgba(243, 184, 109, 0.22);
}

.redeem-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow: 0 16px 26px rgba(243, 184, 109, 0.35);
}

.redeem-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.manual-token-cell .manual-token-box {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 110px;
  gap: 8px;
  align-items: center;
}

.manual-token-cell input {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #e8d9bb;
  background: #fffdfa;
  font-size: 13px;
}

.manual-token-cell button {
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  color: #704f00;
  font-weight: 600;
  padding: 0 12px;
  height: 32px;
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.manual-token-cell button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.manual-token-tip {
  margin: 0;
  font-size: 11px;
  color: #b19963;
}

.token-input {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #f1d27a;
  background: rgba(255, 249, 230, 0.9);
  color: #8a661d;
  font-size: 13px;
  outline: none;
}

.token-input:focus {
  border-color: #f1cd60;
  box-shadow: 0 0 0 2px rgba(241, 205, 96, 0.25);
}

.copy-btn {
  height: 32px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  color: #704f00;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.copy-btn:active {
  opacity: 0.8;
}

.profile-grid {
  display: grid;
  gap: 4px 14px;
  font-size: 12px;
  color: #704f00;
}

.toolbar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  margin-bottom: 20px;
}

.phase-filters {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}

.phase-btn {
  border: none;
  border-radius: 999px;
  padding: 8px 18px;
  font-size: 13px;
  color: #8f6b2f;
  background: rgba(240, 225, 199, 0.6);
  cursor: pointer;
  transition: all 0.2s ease;
}

.phase-btn.active,
.phase-btn:hover {
  background: linear-gradient(90deg, #fbe7a1 0%, #f1cd60 100%);
  box-shadow: 0 8px 16px rgba(233, 195, 110, 0.25);
  color: #704f00;
}

.phase-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.clear-btn {
  border: none;
  border-radius: 999px;
  padding: 8px 18px;
  font-size: 13px;
  color: #a34738;
  background: rgba(255, 96, 96, 0.12);
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}

.clear-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 6px 12px rgba(255, 96, 96, 0.15);
}

.phase-select-wrapper {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #8f6b2f;
  font-size: 14px;
}

.phase-select {
  min-width: 120px;
}

.floating-bar {
  position: fixed;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  width: min(720px, calc(100% - 32px));
  background: rgba(255, 255, 255, 0.96);
  border-radius: 14px;
  box-shadow: 0 14px 32px rgba(0, 0, 0, 0.1);
  border: 1px solid rgba(235, 209, 168, 0.4);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 18px;
  gap: 12px;
  z-index: 20;
}

.floating-info {
  font-size: 13px;
  color: #8f6b2f;
}

.floating-action {
  border: none;
  border-radius: 999px;
  padding: 8px 20px;
  font-size: 13px;
  font-weight: 600;
  color: #704f00;
  background: linear-gradient(90deg, #ffd7a9 0%, #f4b76c 100%);
  box-shadow: 0 10px 20px rgba(243, 184, 109, 0.28);
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
}

.floating-action:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow: 0 16px 28px rgba(243, 184, 109, 0.4);
}

.floating-action:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  box-shadow: none;
}

.floating-fade-enter-active,
.floating-fade-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.floating-fade-enter-from,
.floating-fade-leave-to {
  opacity: 0;
  transform: translate(-50%, 10px);
}

.log-modal-body {
  max-height: 420px;
  overflow-y: auto;
  padding-right: 8px;
}

.log-empty {
  text-align: center;
  padding: 36px 0;
  color: #8b7b64;
  font-size: 13px;
}

.collapse-enter-active,
.collapse-leave-active {
  transition: all 0.2s ease;
}

.collapse-enter-from,
.collapse-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

.log-panel {
  margin-top: 24px;
  padding: 14px 18px;
  background: rgba(255, 255, 255, 0.92);
  border-radius: 14px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.08);
  border: 1px solid rgba(235, 209, 168, 0.3);
}

.log-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  color: #8f6b2f;
}

.log-header h3 {
  margin: 0;
  font-size: 14px;
}

.log-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}

.log-list li {
  display: grid;
  grid-template-columns: 140px 120px 1fr 60px 1.2fr;
  gap: 10px;
  font-size: 12px;
  color: #704f00;
  align-items: center;
}

.log-time {
  color: #b59b6a;
}

.log-status.success {
  color: #2f9a5a;
}

.log-status.fail {
  color: #d96154;
}

.log-msg {
  color: #8b7b64;
}

@media (max-width: 640px) {
  .page {
    width: 100%;
  }
  .page-header {
    flex-direction: row;
    gap: 8px;
    align-items: flex-start;
  }
  .row-login,
  .row-control {
    grid-template-columns: 1fr;
  }
  .control-left {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .mode-switch {
    width: 100%;
    justify-content: center;
  }
  .transfer-controls {
    width: 100%;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  .family-refresh {
    width: 100%;
    text-align: center;
  }
  .row-bottom {
    grid-template-columns: 1fr;
  }
  .sms-group {
    grid-template-columns: 1fr;
  }
  .actions {
    justify-content: flex-start;
  }
  .token-box {
    grid-template-columns: 1fr;
  }
  .product-select {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .manual-token-cell .manual-token-box {
    grid-template-columns: 1fr;
  }
  .profile-grid {
    grid-template-columns: 1fr;
  }
  .log-list li {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 12px;
  }
  .floating-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 12px;
  }
  .floating-action {
    width: 100%;
    text-align: center;
  }
}
</style>
