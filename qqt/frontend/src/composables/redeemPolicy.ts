import { message } from "ant-design-vue";
import type { AccountDraft, AccountRow } from "@/types/account";
import type { ProductItem } from "@/services/auth";
import type { useRedeemLogs } from "@/composables/useRedeemLogs";
import type { Ref } from "vue";

type AccountState = AccountRow<AccountDraft>;

export interface RedeemPage<Row extends AccountState> {
  accounts: Readonly<Ref<readonly Row[]>>;
  persistAccounts: () => void;
  appendRedeemLog: ReturnType<typeof useRedeemLogs>["appendRedeemLog"];
}

const RATE_LIMIT_KEYWORDS = ["频繁", "稍后再试", "操作过快", "过快"];

export const MAX_REDEEM_RETRY = 3;
export const RETRY_BASE_DELAY = 320;
export const RETRY_RANDOM_DELAY = 520;
export const BULK_REDEEM_GAP = 0;
export const BULK_REDEEM_JITTER = 0;

export function wait(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isRateLimited(msg?: string, status?: unknown) {
  if (status !== undefined && status !== null) {
    const code = String(status);
    if (["-40", "-41", "-42", "-43", "-44"].includes(code)) {
      return true;
    }
  }
  if (!msg) return false;
  return RATE_LIMIT_KEYWORDS.some((keyword) => msg.includes(keyword));
}

export type RedeemAttemptResult = {
  success: boolean;
  msg: string;
  account: AccountState;
  rateLimited: boolean;
  product?: ProductItem;
  status?: unknown;
};

export type RedeemFinalResult = RedeemAttemptResult & {
  attempts: number;
};

export function showRedeemResult(result: RedeemFinalResult) {
  const account = result.account;
  const phone = account.phone || `账号 ${account.id}`;
  const attemptsText =
    result.attempts && result.attempts > 1
      ? `（尝试${result.attempts}次）`
      : "";
  if (result.success) {
    message.success(`${phone}：${result.msg}${attemptsText}`);
  } else if (result.rateLimited) {
    message.warning(`${phone}：${result.msg}${attemptsText}`);
  } else {
    message.error(`${phone}：${result.msg}${attemptsText}`);
  }
}
