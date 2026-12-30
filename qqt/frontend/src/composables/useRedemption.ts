import { DEFAULT_PRODUCT_ID } from "@/composables/useProductCatalog";
import { computed, type Ref } from "vue";
import { message, Modal as AModal } from "ant-design-vue";
import type { AccountDraft, AccountRow } from "@/types/account";
import { redeemProduct, type FamilyMember, type ProductItem } from "@/services/auth";
import { formatFamilyMember, getAccessToken, getAccountLabel } from "@/composables/useAccountLogin";
import {
  MAX_REDEEM_RETRY, RETRY_BASE_DELAY, RETRY_RANDOM_DELAY, BULK_REDEEM_GAP,
  BULK_REDEEM_JITTER, wait, isRateLimited, showRedeemResult,
  type RedeemAttemptResult, type RedeemFinalResult, type RedeemPage,
} from "@/composables/redeemPolicy";

type AccountState = AccountRow<AccountDraft>;

function confirmNonDefaultProduct(account: AccountState) {
  if (
    !account.selectedProductId ||
    account.selectedProductId === DEFAULT_PRODUCT_ID
  ) {
    return Promise.resolve(true);
  }
  const label = getAccountLabel(account);
  return new Promise<boolean>((resolve) => {
    AModal.confirm({
      title: "确认领取非名创优品权益",
      content: `${label} 当前选择的权益不是名创优品（ID 3442），是否继续领取？`,
      okText: "继续领取",
      cancelText: "取消",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

function confirmBulkNonDefaultProducts(targets: AccountState[]) {
  const nonDefault = targets.filter(
    (account) =>
      account.selectedProductId && account.selectedProductId !== DEFAULT_PRODUCT_ID
  );
  if (!nonDefault.length) {
    return Promise.resolve(true);
  }
  const names = nonDefault
    .slice(0, 5)
    .map((account) => getAccountLabel(account))
    .join("、");
  const extra =
    nonDefault.length > 5 ? ` 等 ${nonDefault.length} 个账号` : "";
  return new Promise<boolean>((resolve) => {
    AModal.confirm({
      title: "确认批量领取非名创优品权益",
      content: `以下账号选择的权益不是名创优品（ID 3442）：${names}${extra}，是否继续批量领取？`,
      okText: "继续领取",
      cancelText: "取消",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

interface RegularPage extends RedeemPage<AccountState> {
  products: Readonly<Ref<readonly ProductItem[]>>;
  isBlocked?: () => boolean;
  closeSettingsMenu: () => void;
  productSource: "selection" | "default";
}

export function useRedemption({
  accounts, products, isBlocked, appendRedeemLog, persistAccounts, closeSettingsMenu, productSource,
}: RegularPage) {
  function canRedeem(account: AccountState) {
    return (
      !isBlocked?.() &&
      Boolean(getAccessToken(account)) &&
      Boolean(account.selectedProductId) &&
      Boolean(account.profile) &&
      (!account.transferEnabled || Boolean(account.selectedFamilyId))
    );
  }

  async function redeemAccountOnce(
    account: AccountState
  ): Promise<RedeemAttemptResult> {
    const token = getAccessToken(account);
    if (!token) {
      return {
        success: false,
        msg: "请先登录后再领取",
        account,
        rateLimited: false,
      };
    }
    const product = products.value.find(
      (item) => item.id === account.selectedProductId
    );
    if (!product) {
      return {
        success: false,
        msg: "请选择有效的权益",
        account,
        rateLimited: false,
      };
    }
    if (account.transferEnabled && !account.selectedFamilyId) {
      return {
        success: false,
        msg: "请先选择转赠的家庭圈成员",
        account,
        rateLimited: false,
        product,
      };
    }
    try {
      const resp = await redeemProduct({
        productId: productSource === "selection" ? product.id : DEFAULT_PRODUCT_ID,
        isRandom: product.isRandom ? 1 : 0,
        sourece: 1,
        receivePhone:
          account.transferEnabled && account.selectedFamilyId
            ? account.selectedFamilyId
            : "",
      }, token);
      const status = resp.data?.status;
      const success = status == 1;
      const msg =
        resp.data?.msg || (success ? "领取成功" : "领取失败，请稍后再试");
      return {
        success,
        msg,
        account,
        rateLimited: !success && isRateLimited(msg, status),
        product,
        status,
      };
    } catch (error: any) {
      const msg =
        error?.response?.data?.msg || "权益领取失败，请稍后再试";
      return {
        success: false,
        msg,
        account,
        rateLimited: isRateLimited(msg),
        product,
      };
    }
  }

  async function redeemWithRetry(
    account: AccountState,
    options: { silent?: boolean } = {}
  ): Promise<RedeemFinalResult> {
    const { silent = false } = options;
    const phoneLabel = account.phone || `账号 ${account.id}`;
    let attempts = 0;
    let result: RedeemAttemptResult = {
      success: false,
      msg: "请选择有效的权益",
      account,
      rateLimited: false,
    };

    if (!canRedeem(account)) {
      if (!silent) message.error("请先登录并选择要领取的权益");
      return { ...result, msg: "未满足领取条件", attempts };
    }

    account.redeeming = true;
    try {
      do {
        attempts += 1;
        result = await redeemAccountOnce(account);
        if (!result.rateLimited || attempts >= MAX_REDEEM_RETRY) {
          break;
        }
        if (!silent) {
          message.warning(
            `${phoneLabel}：${result.msg || "请求频繁"}，准备重试 (${attempts}/${MAX_REDEEM_RETRY})`
          );
        }
        await wait(
          RETRY_BASE_DELAY + Math.random() * RETRY_RANDOM_DELAY
        );
      } while (attempts < MAX_REDEEM_RETRY);
    } finally {
      account.redeeming = false;
    }

    const product =
      result.product ||
      products.value.find((item) => item.id === account.selectedProductId);

    const memberLabel =
      account.transferEnabled && account.selectedFamilyId
        ? (() => {
            const member =
              account.familyMembers.find(
                (item) => item.familyMemNum === account.selectedFamilyId
              ) ||
              ({
                familyMemNum: account.selectedFamilyId,
                showFamilyMemNum: account.selectedFamilyId,
                familyMemName: "",
              } as FamilyMember);
            return `（转赠给 ${formatFamilyMember(member)}）`;
          })()
        : "";
    const baseMsg =
      result.msg || (result.success ? "领取成功" : "领取失败，请稍后再试");
    const finalMsg = `${baseMsg}${memberLabel}`;
    const logMsg =
      attempts > 1 ? `${finalMsg}（共尝试${attempts}次）` : finalMsg;

    appendRedeemLog(account, product, result.success, logMsg);
    persistAccounts();

    if (!silent) {
      if (result.success) {
        message.success(finalMsg);
      } else if (result.rateLimited) {
        message.warning(finalMsg);
      } else {
        message.error(finalMsg);
      }
    }

    const finalResult: RedeemFinalResult = {
      ...result,
      msg: finalMsg,
      attempts,
      product,
    };
    return finalResult;
  }

  async function handleRedeem(account: AccountState) {
    if (!canRedeem(account)) {
      if (account.transferEnabled && !account.selectedFamilyId) {
        message.error("请选择要转赠的家庭圈成员");
      } else {
        message.error("请先登录并选择要领取的权益");
      }
      return;
    }
    const confirmed = await confirmNonDefaultProduct(account);
    if (!confirmed) {
      message.info("已取消领取操作");
      return;
    }
    await redeemWithRetry(account);
  }

  async function handleBulkRedeem() {
    const targets = accounts.value.filter((account) => canRedeem(account));
    if (!targets.length) {
      message.info("请先完成登录并选择权益");
      closeSettingsMenu();
      return;
    }
    const bulkConfirmed = await confirmBulkNonDefaultProducts(targets);
    if (!bulkConfirmed) {
      message.info("已取消批量领取");
      closeSettingsMenu();
      return;
    }
    message.loading({
      content: "批量领取中...",
      key: "bulk-redeem",
      duration: 0,
    });
    const tasks = targets.map((account, index) =>
      (async () => {
        if (index > 0 && BULK_REDEEM_GAP > 0) {
          await wait(BULK_REDEEM_GAP + Math.random() * BULK_REDEEM_JITTER);
        }
        return redeemWithRetry(account, { silent: true });
      })()
    );
    const results = await Promise.all(tasks);
    closeSettingsMenu();
    message.destroy("bulk-redeem");
    results.forEach(showRedeemResult);
    persistAccounts();
  }

  const loggedInCount = computed(() =>
    accounts.value.filter((account) => Boolean(getAccessToken(account))).length
  );

  const selectableCount = computed(() =>
    accounts.value.filter((account) => canRedeem(account)).length
  );

  return { canRedeem, handleRedeem, handleBulkRedeem, loggedInCount, selectableCount };
}
