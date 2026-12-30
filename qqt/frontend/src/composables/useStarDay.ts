import { computed, ref } from "vue";
import dayjs from "dayjs";
import { message } from "ant-design-vue";
import type { StarDayAccountDraft, AccountRow } from "@/types/account";
import { redeemStarDayProduct, type ProductItem } from "@/services/auth";
import { getAccessToken, getAccountLabel } from "@/composables/useAccountLogin";
import {
  MAX_REDEEM_RETRY, RETRY_BASE_DELAY, RETRY_RANDOM_DELAY, BULK_REDEEM_GAP,
  BULK_REDEEM_JITTER, wait, isRateLimited, showRedeemResult,
  type RedeemAttemptResult, type RedeemFinalResult, type RedeemPage,
} from "@/composables/redeemPolicy";

type AccountState = AccountRow<StarDayAccountDraft>;
const STAR_DAY_PRODUCT_STORAGE_KEY = "qqt-star-day-product-id";
const DEFAULT_STAR_DAY_PRODUCT_ID = "3537";
const STAR_DAY_START_DAY = 26;
const STAR_DAY_END_DAY = 28;

export function isStarDayDate(now = dayjs()) {
  const date = now.date();
  return date >= STAR_DAY_START_DAY && date <= STAR_DAY_END_DAY;
}

interface StarDayPage extends RedeemPage<AccountState> {
  closeSettingsMenu?: () => void;
}

export function useStarDay({
  accounts, appendRedeemLog, persistAccounts, closeSettingsMenu,
}: StarDayPage) {
  const starDayProductId = ref(DEFAULT_STAR_DAY_PRODUCT_ID);

  const bulkStarDayRedeeming = ref(false);

  function getStoredStarDayProductId() {
    return (
      localStorage.getItem(STAR_DAY_PRODUCT_STORAGE_KEY) ||
      DEFAULT_STAR_DAY_PRODUCT_ID
    );
  }

  function persistStarDayProductId() {
    const productId = starDayProductId.value.trim();
    if (!productId) {
      starDayProductId.value = DEFAULT_STAR_DAY_PRODUCT_ID;
    }
    localStorage.setItem(STAR_DAY_PRODUCT_STORAGE_KEY, starDayProductId.value);
  }

  function getStarDayAvailability(account: AccountState) {
    if (!getAccessToken(account) || !account.profile) {
      return {
        available: false,
        msg: "请先登录并获取用户信息",
      };
    }
    if (!starDayProductId.value.trim()) {
      return {
        available: false,
        msg: "请先填写星动日权益ID",
      };
    }
    return {
      available: true,
      msg: `星动日权益ID ${starDayProductId.value.trim()}`,
    };
  }

  function canStartStarDayRedeem(account: AccountState) {
    return (
      Boolean(getAccessToken(account)) &&
      Boolean(account.profile) &&
      Boolean(starDayProductId.value.trim()) &&
      !account.starDayRedeeming &&
      !bulkStarDayRedeeming.value
    );
  }

  async function redeemStarDayAccountOnce(
    account: AccountState
  ): Promise<RedeemAttemptResult> {
    const token = getAccessToken(account);
    const availability = getStarDayAvailability(account);
    const productId = starDayProductId.value.trim();
    const product = {
      id: Number(productId) || 0,
      qyName: `星动日权益 ID ${productId}`,
      stock: 0,
      transferable: 0,
      levelable: "",
      phase: "star-day",
      isRandom: false,
      status: 0,
    } as ProductItem;

    if (!token || !availability.available) {
      return {
        success: false,
        msg: availability.msg,
        account,
        rateLimited: false,
        product,
      };
    }

    try {
      const numericProductId = Number(productId);
      const resp = await redeemStarDayProduct({ productId: numericProductId }, token);
      const status = resp.data?.status;
      const success = status == 1;
      const msg =
        resp.data?.msg || (success ? "星动日权益领取成功" : "星动日权益领取失败");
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
        error?.response?.data?.msg || "星动日权益领取失败，请稍后再试";
      return {
        success: false,
        msg,
        account,
        rateLimited: isRateLimited(msg),
        product,
      };
    }
  }

  async function redeemStarDayWithRetry(
    account: AccountState,
    options: { silent?: boolean } = {}
  ): Promise<RedeemFinalResult> {
    const { silent = false } = options;
    const phoneLabel = account.phone || `账号 ${account.id}`;
    let attempts = 0;
    let result: RedeemAttemptResult = {
      success: false,
      msg: "未满足星动日领取条件",
      account,
      rateLimited: false,
    };

    const availability = getStarDayAvailability(account);
    if (!availability.available) {
      if (!silent) message.warning(availability.msg);
      return { ...result, msg: availability.msg, attempts };
    }

    account.starDayRedeeming = true;
    try {
      do {
        attempts += 1;
        result = await redeemStarDayAccountOnce(account);
        if (!result.rateLimited || attempts >= MAX_REDEEM_RETRY) {
          break;
        }
        if (!silent) {
          message.warning(
            `${phoneLabel}：${result.msg || "请求频繁"}，准备重试 (${attempts}/${MAX_REDEEM_RETRY})`
          );
        }
        await wait(RETRY_BASE_DELAY + Math.random() * RETRY_RANDOM_DELAY);
      } while (attempts < MAX_REDEEM_RETRY);
    } finally {
      account.starDayRedeeming = false;
    }

    const baseMsg =
      result.msg ||
      (result.success ? "星动日权益领取成功" : "星动日权益领取失败");
    const logMsg = attempts > 1 ? `${baseMsg}（共尝试${attempts}次）` : baseMsg;

    appendRedeemLog(account, result.product, result.success, logMsg);
    persistAccounts();

    if (!silent) {
      if (result.success) {
        message.success(baseMsg);
      } else if (result.rateLimited) {
        message.warning(baseMsg);
      } else {
        message.error(baseMsg);
      }
    }

    return {
      ...result,
      msg: baseMsg,
      attempts,
    };
  }

  async function handleStarDayRedeem(account: AccountState) {
    persistStarDayProductId();
    await redeemStarDayWithRetry(account);
  }

  async function handleBulkStarDayRedeem() {
    persistStarDayProductId();
    const targets = accounts.value.filter((account) =>
      canStartStarDayRedeem(account)
    );
    if (!targets.length) {
      message.info("请先完成登录并填写星动日权益ID");
      closeSettingsMenu?.();
      return;
    }
    const unavailable = targets.filter(
      (account) => !getStarDayAvailability(account).available
    );
    if (unavailable.length) {
      const first = unavailable[0];
      message.warning(`${getAccountLabel(first)}：${getStarDayAvailability(first).msg}`);
      closeSettingsMenu?.();
      return;
    }

    bulkStarDayRedeeming.value = true;
    message.loading({
      content: "星动日批量领取中...",
      key: "bulk-star-day-redeem",
      duration: 0,
    });
    try {
      const tasks = targets.map((account, index) =>
        (async () => {
          if (index > 0 && BULK_REDEEM_GAP > 0) {
            await wait(BULK_REDEEM_GAP + Math.random() * BULK_REDEEM_JITTER);
          }
          return redeemStarDayWithRetry(account, { silent: true });
        })()
      );
      const results = await Promise.all(tasks);
      results.forEach(showRedeemResult);
    } finally {
      closeSettingsMenu?.();
      message.destroy("bulk-star-day-redeem");
      bulkStarDayRedeeming.value = false;
    }
  }

  const starDayTimeText = computed(() => {
    const loggedAccount = accounts.value.find((account) => account.profile);
    if (!loggedAccount) {
      return "登录后点击即发送领取请求";
    }
    return `当前示例账号网龄${loggedAccount.profile?.netAge ?? "-"}，点击即发送领取请求`;
  });

  const starDayStartableCount = computed(() =>
    accounts.value.filter((account) => canStartStarDayRedeem(account)).length
  );

  const starDayStatusText = computed(() =>
    "星动日固定ID领取"
  );

  return {
    starDayTimeText, starDayStartableCount, starDayStatusText,
    starDayProductId, bulkStarDayRedeeming, getStoredStarDayProductId, persistStarDayProductId,
    canStartStarDayRedeem, handleStarDayRedeem, handleBulkStarDayRedeem,
  };
}
