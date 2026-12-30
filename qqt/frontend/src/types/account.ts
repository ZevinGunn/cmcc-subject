import type { UnwrapNestedRefs } from "vue";
import type { useCountdown } from "@/composables/useCountdown";
import type { FamilyMember } from "@/services/auth";

// 传入 reactive 的原始数据含有秒数 ref。页面与事件处理函数收到的是解包后的行。
export interface AccountDraft {
  id: number;
  phone: string;
  code: string;
  sending: boolean;
  loggingIn: boolean;
  smsSent: boolean;
  profile: Record<string, unknown> | null;
  cookies: Record<string, string>[];
  countdown: ReturnType<typeof useCountdown>;
  selectedProductId: number | null;
  redeeming: boolean;
  locked: boolean;
  showLogin: boolean;
  manualToken: string;
  applyingToken: boolean;
  authMode: "sms" | "manual";
  transferEnabled: boolean;
  familyMembers: FamilyMember[];
  familyLoading: boolean;
  selectedFamilyId: string | null;
}

export interface StarDayAccountDraft extends AccountDraft {
  starDayRedeeming: boolean;
}

export interface HomeAccountDraft extends StarDayAccountDraft {
  loungeCookies: Record<string, string>[];
}

export type AccountRow<T extends AccountDraft> = UnwrapNestedRefs<T>;
