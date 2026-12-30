<template>
  <div class="page table-layout">
    <div class="page-inner">
      <!-- 顶部操作栏：标题与全局设置入口 -->
      <header class="page-header">
        <div class="header-actions">
          <a-dropdown :trigger="['click']" v-model:open="settingsMenuOpen">
            <button class="settings-btn" type="button">
              <span class="settings-icon">⚙️</span>
            </button>
            <template #overlay>
              <a-menu class="settings-menu">
                <a-menu-item
                  key="add"
                  @click="
                    () => {
                      closeSettingsMenu();
                      addAccount();
                    }
                  "
                >
                  新增账号
                </a-menu-item>
                <a-menu-item
                  key="logs"
                  @click="
                    () => {
                      closeSettingsMenu();
                      toggleLogs();
                    }
                  "
                >
                  {{ showLogs ? "隐藏日志" : "查看日志" }}
                </a-menu-item>
                <a-menu-item
                  key="clearCache"
                  @click="
                    () => {
                      closeSettingsMenu();
                      clearCache();
                    }
                  "
                >
                  清除缓存
                </a-menu-item>
                <a-menu-item
                  key="clearLogs"
                  @click="
                    () => {
                      closeSettingsMenu();
                      clearLogs();
                    }
                  "
                >
                  清除领取日志
                </a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
        </div>
      </header>

      <section v-if="!isStarDayMode" class="phase-toolbar">
        <div class="phase-select-wrapper">
          <label>权益分类</label>
          <PhaseSelect
            class="phase-select"
            :value="isStarDayMode ? undefined : currentPhase"
            :options="phaseOptions"
            :disabled="isStarDayMode || loadingProducts"
            @change="(value) => handlePhaseChange(value)"
            :placeholder="isStarDayMode ? '星动日固定权益模式' : '权益分类'"
            size="small"
          />
        </div>
        <div class="toolbar-stats">
          <span>已登录：{{ loggedInCount }}</span>
          <span>可领取：{{ selectableCount }}</span>
          <button type="button" class="toolbar-add" @click="addAccount()">
            + 新增账号
          </button>
        </div>
      </section>

      <section v-if="isStarDayMode" class="star-day-toolbar">
        <div class="star-day-main">
          <div class="star-day-field">
            <label>星动日权益ID</label>
            <input
              v-model.trim="starDayProductId"
              type="text"
              inputmode="numeric"
              placeholder="例如 3537"
              @change="persistStarDayProductId"
            />
          </div>
          <div class="star-day-status">
            <strong>{{ starDayStatusText }}</strong>
            <span>{{ starDayTimeText }}</span>
          </div>
        </div>
        <button
          type="button"
          class="star-day-bulk"
          :disabled="!starDayStartableCount || bulkStarDayRedeeming"
          @click="handleBulkStarDayRedeem"
        >
          {{ bulkStarDayRedeeming ? "星动日领取中..." : "一键领取星动日" }}
        </button>
      </section>

      <div v-if="accounts.length" class="table-wrapper">
        <a-table
          class="account-table"
          :columns="tableColumns"
          :data-source="accounts"
          :scroll="tableScroll"
          :pagination="false"
          row-key="id"
          bordered
        >
          <template #bodyCell="{ column, record, index }">
            <template v-if="column.key === 'index'">
              <div class="col-index">
                <span>{{ index + 1 }}</span>
              </div>
            </template>
            <template v-else-if="column.key === 'status'">
              <div class="col-status">
                <span class="status-tag" :class="{ success: record.profile }">
                  {{ record.profile ? "登录成功" : "未登录" }}
                </span>
              </div>
            </template>
            <template v-else-if="column.key === 'sms'">
              <div class="col-sms">
                <input
                  v-model.trim="record.phone"
                  type="tel"
                  maxlength="11"
                  placeholder="中国移动号码"
                  :disabled="record.authMode === 'manual'"
                />
                <div class="code-row">
                  <input
                    v-model.trim="record.code"
                    type="text"
                    maxlength="6"
                    placeholder="验证码"
                    :disabled="record.authMode === 'manual'"
                  />
                </div>
              </div>
            </template>
            <template v-else-if="column.key === 'tokenInput'">
              <div class="col-token-input">
                <input
                  v-model.trim="record.manualToken"
                  type="text"
                  placeholder="ACCESS_TOKEN / Cookies"
                  :disabled="record.authMode !== 'manual' || record.applyingToken"
                />
              </div>
            </template>
            <template v-else-if="column.key === 'tokenDisplay'">
              <div class="col-token-display">
                <div v-if="getAccessToken(record)" class="token-box">
                  <input
                    class="token-input"
                    :value="getTokenText(record)"
                    readonly
                  />
                  <button type="button" class="copy-btn" @click="copyToken(record)">
                    复制
                  </button>
                </div>
                <span v-else class="token-empty">登录后可见</span>
              </div>
            </template>
            <template v-else-if="column.key === 'transfer'">
              <div class="col-transfer">
                <ASwitch
                  :checked="record.transferEnabled"
                  checked-children="转赠"
                  un-checked-children="自己"
                  :disabled="isStarDayMode"
                  @change="(checked: boolean) => handleTransferToggle(record, checked)"
                />
              </div>
            </template>
            <template v-else-if="column.key === 'family'">
              <div class="col-family">
                <FamilySelect
                  class="family-select"
                  :value="record.selectedFamilyId"
                  :options="record.familyMembers.map((member) => ({
                    label: formatFamilyMember(member),
                    value: member.familyMemNum,
                  }))"
                  :loading="record.familyLoading"
                  :disabled="isStarDayMode || !record.transferEnabled || record.familyLoading"
                  placeholder="选择家庭圈成员"
                  @change="(value: string | undefined) => handleFamilySelect(record, value)"
                  allow-clear
                />
                <button
                  type="button"
                  class="family-refresh"
                  :disabled="isStarDayMode || !record.transferEnabled || record.familyLoading"
                  @click="refreshFamilyMembers(record, { silent: false, force: true })"
                >
                  {{
                    record.familyLoading ? "加载中..." : "刷新成员"
                  }}
                </button>
                <p
                  v-if="record.transferEnabled && !record.familyLoading && !record.familyMembers.length"
                  class="family-tip"
                >
                  暂无成员
                </p>
              </div>
            </template>
            <template v-else-if="column.key === 'product'">
              <div class="col-product">
                <ProductSelect
                  class="product-select-box"
                  :value="isStarDayMode ? undefined : record.selectedProductId"
                  :options="filteredProductsByPhase"
                  :fieldNames="{ label: 'qyName', value: 'id' }"
                  :disabled="isStarDayMode || loadingProducts || record.locked || !filteredProductsByPhase.length"
                  @change="(value) => handleProductChange(record, value)"
                  :placeholder="isStarDayMode ? '星动日不使用常规权益' : '请选择权益'"
                />
                <span class="info-tip">
                  {{ isStarDayMode ? "星动日仅领取固定ID权益" : `默认锁定：${record.locked ? "是" : "否"}` }}
                </span>
              </div>
            </template>
            <template v-else-if="column.key === 'mode'">
              <div class="col-mode">
                <ASwitch
                  :checked="record.authMode === 'manual'"
                  checked-children="TOKEN"
                  un-checked-children="验证码"
                  @change="(checked: boolean) =>
                    setAuthMode(record, checked ? 'manual' : 'sms')
                  "
                />
              </div>
            </template>
            <template v-else-if="column.key === 'actions'">
              <div class="col-actions">
                <template v-if="!record.profile">

                <button
                  type="button"
                  class="action-btn send"
                  :disabled="
                    record.authMode !== 'sms' ||
                    record.sending ||
                    record.countdown.seconds > 0 ||
                    !isPhoneValid(record)
                  "
                  @click="handleSendSms(record)"
                >
                  {{ record.countdown.seconds > 0 ? `${record.countdown.seconds} 秒` : "发送验证码" }}
                </button>
                <button
                  type="button"
                  class="action-btn login"
                  :disabled="record.authMode !== 'sms' || !canSubmit(record)"
                  @click="handleLogin(record)"
                >
                  {{ record.loggingIn ? "登录中..." : "验证码登录" }}
                </button>
                <button
                  type="button"
                  class="action-btn token"
                  :disabled="
                    record.authMode !== 'manual' ||
                    !record.manualToken ||
                    record.applyingToken
                  "
                  @click="handleManualToken(record)"
                >
                  {{ record.applyingToken ? "验证中..." : "TOKEN登录" }}
                </button>
                </template>
                <button
                  v-if="!isStarDayMode"
                  type="button"
                  class="action-btn redeem"
                  :disabled="!canRedeem(record)"
                  @click="handleRedeem(record)"
                >
                  {{ record.redeeming ? "领取中..." : "领取" }}
                </button>
                <button
                  v-if="isStarDayMode"
                  type="button"
                  class="action-btn star"
                  :disabled="!canStartStarDayRedeem(record)"
                  @click="handleStarDayRedeem(record)"
                >
                  {{ record.starDayRedeeming ? "星动日领取中..." : "星动日" }}
                </button>
                <button
                  v-if="accounts.length > 1"
                  type="button"
                  class="remove-btn"
                  @click="confirmRemoveAccount(record)"
                >
                  删除
                </button>
              </div>
            </template>
          </template>
        </a-table>
      </div>

      <div v-else class="empty-state">
        <p>当前还没有账号，可通过右上角设置或上方按钮新增账号。</p>
        <button type="button" class="primary-btn" @click="addAccount()">立即新增</button>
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
      <div v-else class="log-empty">暂无领取记录</div>
    </a-modal>

    <transition name="floating-fade">
      <div class="floating-bar" v-if="accounts.length">
        <div class="floating-info">
          已登录账号：{{ loggedInCount }}，{{ isStarDayMode ? `可领取星动日：${starDayStartableCount}` : `已选择权益：${selectableCount}` }}
        </div>
        <button
          type="button"
          class="floating-action"
          :disabled="isStarDayMode ? !starDayStartableCount || bulkStarDayRedeeming : !selectableCount"
          @click="handleFloatingBulkRedeem"
        >
          {{ isStarDayMode ? (bulkStarDayRedeeming ? "星动日领取中..." : "一键领取星动日") : "一键领取权益" }}
        </button>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
// Vue 组合式 API 基础方法
import { reactive, ref, onMounted, computed } from "vue";
// Ant Design Vue 组件与全局提示
import {
  Dropdown as ADropdown,
  Menu as AMenu,
  Table,
  Switch,
} from "ant-design-vue";
import { FamilySelect, PhaseSelect, ProductSelect } from "@/components/accountControls";
import type { AccountTable, BooleanSwitch } from "@/components/accountControls";
import { filterProductOption } from "@/composables/useProductCatalog";
import { useRedemption } from "@/composables/useRedemption";
import { useStarDay, isStarDayDate } from "@/composables/useStarDay";
import {
  useAccountLogin, watchAccountProfiles, isPhoneValid, canSubmit, getAccessToken, getTokenText,
  formatFamilyMember, handleSendSms,
} from "@/composables/useAccountLogin";
import { useAccountCards } from "@/composables/useAccountCards";
import { useRedeemLogs } from "@/composables/useRedeemLogs";
import { useTokenCopy } from "@/composables/useTokenCopy";

import type { StarDayAccountDraft, AccountRow } from "@/types/account";

type AccountState = AccountRow<StarDayAccountDraft>;

// 仅桌面端引入表格和开关，移动页面无需加载这些组件。
const ATable = Table as AccountTable;
const ASwitch = Switch as BooleanSwitch;

const accounts = ref<AccountState[]>([]);
const isStarDayMode = computed(() => isStarDayDate());
const {
  catalog, addAccount, confirmRemoveAccount, restoreAccounts, persistAccounts, clearCachedAccounts,
} = useAccountCards(accounts, {
  lockedByDefault: true,
  desktop: { isStarDayDate, isStarDayMode },
  createRow: draft => reactive<StarDayAccountDraft>({ ...draft, starDayRedeeming: false }),
});

const {
  products, currentPhase, loadingProducts, phaseOptions, filteredProductsByPhase,
  fillMissingSelections, loadProductsByPhase, handlePhaseChange, handleProductChange,
  watchProducts, watchPhase, clearRegularProductSelections,
} = catalog;
const { redeemLogs, restoreLogs, appendRedeemLog, clearLogs } = useRedeemLogs();
// 是否展示领取日志
const showLogs = ref(false);
const settingsMenuOpen = ref(false);
const closeSettingsMenu = () => {
  settingsMenuOpen.value = false;
};

const {
  loadInitialProfiles, toggleLoginArea, setAuthMode, refreshFamilyMembers, handleTransferToggle,
  handleFamilySelect, handleLogin, handleManualToken,
} = useAccountLogin(persistAccounts, "desktop");

const { canRedeem, handleRedeem, handleBulkRedeem, loggedInCount, selectableCount } = useRedemption({
  accounts, products, appendRedeemLog, persistAccounts,
  isBlocked: isStarDayDate,
  closeSettingsMenu,
  productSource: "default",
});

const {
  starDayTimeText, starDayStartableCount, starDayStatusText,
  starDayProductId, bulkStarDayRedeeming, getStoredStarDayProductId, persistStarDayProductId,
  canStartStarDayRedeem, handleStarDayRedeem, handleBulkStarDayRedeem,
} = useStarDay({ accounts, appendRedeemLog, persistAccounts });

function handleFloatingBulkRedeem() {
  if (isStarDayMode.value) {
    handleBulkStarDayRedeem();
    return;
  }
  handleBulkRedeem();
}

const { copyToken } = useTokenCopy(persistAccounts, "input");

// 清除所有账号缓存并重置
function clearCache() {
  clearCachedAccounts();
  closeSettingsMenu();
}

// 展示/隐藏领取日志面板
function toggleLogs() {
  showLogs.value = !showLogs.value;
  if (showLogs.value) {
    closeSettingsMenu();
  }
}

onMounted(async () => {
  starDayProductId.value = getStoredStarDayProductId();
  restoreAccounts();
  restoreLogs();
  if (isStarDayDate()) {
    clearRegularProductSelections();
    persistAccounts();
  } else {
    await loadProductsByPhase(currentPhase.value);
    fillMissingSelections();
  }
  await loadInitialProfiles(accounts.value);
});

// 权益数据更新时，补齐账号的默认权益
watchProducts();

// 监听 token 变化，自动刷新用户信息与家庭圈
watchAccountProfiles(accounts, refreshFamilyMembers);

const tableColumns = computed(() => [
  { title: "序号", dataIndex: "index", key: "index", width: 80, align: "center" as const },
  { title: "状态", dataIndex: "status", key: "status", width: 120, align: "center" as const },
  { title: "手机号/验证码", dataIndex: "sms", key: "sms", width: 280, align: "center" as const  },
  { title: "TOKEN登录", dataIndex: "tokenInput", key: "tokenInput", width: 320, align: "center" as const },
  { title: "TOKEN展示", dataIndex: "tokenDisplay", key: "tokenDisplay", width: 420, align: "center" as const },
  ...(
    isStarDayMode.value
      ? []
      : [
          { title: "转赠", dataIndex: "transfer", key: "transfer", width: 120, align: "center" as const },
          { title: "家庭圈成员", dataIndex: "family", key: "family", width: 260, align: "center" as const },
          { title: "权益选择", dataIndex: "product", key: "product", width: 260, align: "center" as const },
        ]
  ),
  { title: "登录方式", dataIndex: "mode", key: "mode", width: 120, align: "center" as const },
  {
    title: "操作",
    dataIndex: "actions",
    key: "actions",
    width: 330,
  },
]);

const MIN_TABLE_SCROLL_WIDTH = 1200;
const tableScroll = computed(() => {
  const totalWidth = tableColumns.value.reduce((sum, column) => {
    const columnWidth = Number(column.width);
    return sum + (Number.isNaN(columnWidth) ? 0 : columnWidth);
  }, 0);
  return {
    x: Math.max(totalWidth, MIN_TABLE_SCROLL_WIDTH),
  };
});

watchPhase();

watchAccountProfiles(accounts);
</script>

<style scoped>
.page.table-layout {
  width: 100%;
  min-height: 100vh;
  padding: 36px 24px;
  box-sizing: border-box;
}

.page-inner {
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.page-header {
  display: flex;
  justify-content: flex-end;
  align-items: center;
}

.settings-btn {
  border: none;
  background: #fff;
  border-radius: 999px;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 10px 28px rgba(172, 137, 70, 0.24);
  cursor: pointer;
}

.settings-icon {
  font-size: 18px;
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

.phase-toolbar {
  overflow: hidden;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 24px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 14px 30px rgba(209, 181, 126, 0.18);
}

.phase-select-wrapper {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.phase-select-wrapper label {
  font-size: 13px;
  color: #a17c3e;
}

.phase-select {
  width: 330px;
}

.toolbar-stats {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 13px;
  color: #8a6a2c;
}

.toolbar-add {
  border: none;
  background: linear-gradient(90deg, #ffe6a0 0%, #f8c75f 100%);
  color: #704f00;
  padding: 8px 16px;
  border-radius: 999px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 12px 24px rgba(234, 193, 110, 0.4);
}

.star-day-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: 16px 24px;
  border-radius: 14px;
  background: rgba(250, 253, 255, 0.96);
  border: 1px solid rgba(120, 174, 210, 0.18);
  box-shadow: 0 14px 30px rgba(94, 142, 175, 0.12);
}

.star-day-main {
  display: flex;
  align-items: center;
  gap: 18px;
}

.star-day-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.star-day-field label {
  font-size: 13px;
  color: #32627f;
}

.star-day-field input {
  width: 180px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #c8ddea;
  background: #fff;
  font-size: 13px;
}

.star-day-status {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  color: #426b82;
}

.star-day-status strong {
  color: #214f67;
}

.star-day-bulk {
  border: none;
  background: linear-gradient(90deg, #77c8d8 0%, #3f8eb4 100%);
  color: #fff;
  padding: 9px 18px;
  border-radius: 999px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 12px 24px rgba(74, 142, 177, 0.28);
  white-space: nowrap;
}

.star-day-bulk:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.table-wrapper {
  width: 100%;
  overflow: auto;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: 0 30px 60px rgba(199, 167, 105, 0.2);
}

.account-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
}

.account-table thead th {
  text-align: left;
  padding: 16px 12px;
  font-size: 13px;
  font-weight: 600;
  color: #77541a;
  background: rgba(255, 238, 201, 0.56);
}

.account-table tbody td {
  padding: 14px 12px;
  vertical-align: top;
  border-top: 1px solid rgba(214, 191, 150, 0.35);
}

.account-table tbody tr:hover td {
  background: rgba(255, 248, 230, 0.5);
}

.status-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(203, 164, 94, 0.18);
  font-size: 12px;
  color: #9b772e;
}

.status-tag.success {
  background: rgba(58, 168, 106, 0.12);
  color: #2f9a5a;
}

.col-index {
  font-weight: 600;
  color: #8a6a2c;
  text-align: center;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.remove-btn {
  border: none;
  background: #f6dfa9;
  color: #694707;
  border-radius: 8px;
  padding: 6px 12px;
  cursor: pointer;
  white-space: nowrap;
}

.col-sms input,
.col-token-input input,
.family-select,
.product-select-box {
  width: 100%;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid #e8d9bb;
  background: #fff;
  font-size: 13px;
  min-width: 240px;
}

.code-row {
  margin-top: 6px;
}


.token-box {
  width: 100%;
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 320px;
}

.token-input {
  width: 100%;
  border: 1px solid #e8d9bb;
  border-radius: 8px;
  padding: 6px 10px;
  background: #fff;
  min-width: 320px;
}

.copy-btn {
  border: none;
  border-radius: 8px;
  padding: 6px 12px;
  background: #f6dfa9;
  color: #694707;
  cursor: pointer;
  white-space: nowrap;
}

.token-empty {
  font-size: 12px;
  color: #b08a4f;
}

.col-transfer,
.col-mode {
  display: flex;
  align-items: center;
  justify-content: center;
}

.family-tip {
  font-size: 12px;
  color: #d78b00;
  margin-top: 6px;
}

.family-refresh {
  margin-top: 6px;
  border: none;
  border-radius: 8px;
  padding: 6px 12px;
  background: rgba(255, 226, 175, 0.7);
  color: #7f5a16;
  cursor: pointer;
}

.family-refresh:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.col-product .info-tip {
  display: inline-block;
  margin-top: 4px;
  font-size: 12px;
  color: #a0803f;
}

.mode-switcher {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #8f6a24;
}

.col-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 140px));
  gap: 8px;
}

.action-btn {
  border: none;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  background: rgba(255, 228, 184, 0.7);
  color: #704f00;
  transition: opacity 0.2s ease;
}

.action-btn.redeem {
  background: linear-gradient(90deg, #ffcc70 0%, #f5a623 100%);
  color: #fff;
  box-shadow: 0 18px 32px rgba(236, 169, 60, 0.3);
}

.action-btn.star {
  background: linear-gradient(90deg, #72c7d5 0%, #3d8bb0 100%);
  color: #fff;
  box-shadow: 0 18px 32px rgba(64, 136, 173, 0.24);
}

.action-btn.token {
  background: rgba(206, 237, 208, 0.8);
  color: #2f9a5a;
}

.action-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.empty-state {
  text-align: center;
  padding: 80px 20px;
  background: rgba(255, 255, 255, 0.85);
  border-radius: 18px;
  box-shadow: 0 24px 48px rgba(198, 168, 105, 0.2);
}

.log-modal-body {
  max-height: 520px;
  overflow-y: auto;
}

.log-header {
  display: flex;
  justify-content: space-between;
  margin-bottom: 12px;
  color: #7b5b20;
}

.log-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.log-list li {
  display: grid;
  grid-template-columns: 160px 140px 1fr 80px 1fr;
  gap: 8px;
  padding: 10px 0;
  border-bottom: 1px solid #f0e4c3;
  font-size: 13px;
  color: #7a5a1a;
}

.log-status.success {
  color: #2f9a5a;
}

.log-status.fail {
  color: #cc4a3c;
}

.log-empty {
  text-align: center;
  color: #a78645;
  padding: 20px 0;
}

.floating-bar {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  background: #fff;
  padding: 12px 20px;
  border-radius: 999px;
  box-shadow: 0 16px 30px rgba(171, 140, 70, 0.25);
  display: flex;
  align-items: center;
  gap: 18px;
}

.floating-info {
  font-size: 13px;
  color: #836024;
}

.floating-action {
  border: none;
  padding: 10px 20px;
  border-radius: 999px;
  background: linear-gradient(90deg, #ffe6a0 0%, #f8c75f 100%);
  color: #704f00;
  font-weight: 600;
  cursor: pointer;
}

.floating-action:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.floating-fade-enter-active,
.floating-fade-leave-active {
  transition: opacity 0.2s ease;
}

.floating-fade-enter-from,
.floating-fade-leave-to {
  opacity: 0;
}
</style>
