import { watch, type Ref } from "vue";
import { message } from "ant-design-vue";
import dayjs from "dayjs";
import {
  applyManualToken, fetchFamilyMembers, fetchUserProfile, sendSmsCode, smsLogin,
  type FamilyMember,
} from "@/services/auth";
import type { AccountDraft, AccountRow } from "@/types/account";

type AccountState = AccountRow<AccountDraft>;
const PHONE_REGEX = /^1[3-9]\d{9}$/;

function extractAccessToken(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const segments = trimmed
    .split(";")
    .map((segment) => segment.trim())
    .filter(Boolean);
  for (const segment of segments) {
    const equalIndex = segment.indexOf("=");
    if (equalIndex === -1) continue;
    const key = segment.slice(0, equalIndex).trim();
    if (key.toLowerCase() !== "access_token") continue;
    const valueRaw = segment.slice(equalIndex + 1).trim();
    if (!valueRaw) continue;
    try {
      return decodeURIComponent(valueRaw);
    } catch {
      return valueRaw;
    }
  }
  if (trimmed.toLowerCase().startsWith("access_token=")) {
    const value = trimmed.slice("access_token=".length).trim();
    if (value) {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function isPhoneValid(account: AccountState) {
  return PHONE_REGEX.test(account.phone);
}

function isCodeValid(account: AccountState) {
  return account.code.length === 6;
}

export function canSubmit(account: AccountState) {
  return (
    isPhoneValid(account) &&
    isCodeValid(account) &&
    account.smsSent &&
    !account.loggingIn
  );
}

export function getAccessToken(account: AccountState) {
  const tokenItem = account.cookies.find((item) => item.access_token);
  return tokenItem?.access_token || "";
}

export function getTokenText(account: AccountState) {
  const token = getAccessToken(account);
  return token ? `access_token=${token}` : "";
}

export function formatFamilyMember(member: FamilyMember) {
  const displayNumber = member.showFamilyMemNum || member.familyMemNum;
  const name = member.familyMemName ? `（${member.familyMemName}）` : "";
  return `${displayNumber}${name}`;
}

export function getAccountLabel(account: AccountState) {
  return account.phone || `账号 ${account.id}`;
}

export async function handleSendSms(account: AccountState) {
  if (!isPhoneValid(account)) {
    message.error("请输入正确的中国移动手机号");
    return;
  }
  try {
    account.sending = true;
    await sendSmsCode(account.phone);
    account.smsSent = true;
    account.countdown.reset();
    account.countdown.start();
    message.success("验证码已发送");
    console.log("[sms-send-success]", dayjs().format("YYYY-MM-DD HH:mm:ss"));
  } catch (error: any) {
    const msg = error?.response?.data?.msg || "验证码发送失败，请稍后重试";
    message.error(msg);
    account.countdown.reset();
    account.smsSent = false;
  } finally {
    account.sending = false;
  }
}

export function useAccountLogin(persistAccounts: () => void, view: "desktop" | "mobile") {
  const desktop = view === "desktop";
  const credential = desktop ? "TOKEN" : "凭证";

  function toggleLoginArea(account: AccountState) {
    if (account.authMode !== "sms" || account.profile) return;
    account.showLogin = !account.showLogin;
    persistAccounts();
  }

  function setAuthMode(account: AccountState, mode: "sms" | "manual") {
    if (account.authMode === mode) return;
    account.authMode = mode;
    if (mode === "manual") {
      account.showLogin = false;
      account.smsSent = false;
      account.code = "";
      account.countdown.reset();
    } else {
      account.manualToken = "";
      account.showLogin = true;
    }
    if (!account.profile) {
      persistAccounts();
    }
  }

  async function refreshFamilyMembers(
    account: AccountState,
    { silent = false, force = false } = {}
  ) {
    if (!force && account.familyMembers.length) {
      return;
    }
    const token = getAccessToken(account);
    if (!token) {
      account.familyMembers = [];
      if (!silent) {
        message.error("请先登录后再获取家庭圈成员");
      }
      return;
    }
    try {
      account.familyLoading = true;
      const resp = await fetchFamilyMembers(token);
      if (resp.data?.status != 1) {
        if (!silent) {
          message.error(resp.data?.msg || "家庭圈成员获取失败");
        }
        account.familyMembers = [];
      } else {
        const list =
          (resp.data?.data?.familyList as FamilyMember[]) ||
          (Array.isArray(resp.data?.familyList)
            ? (resp.data?.familyList as FamilyMember[])
            : []);
        account.familyMembers = Array.isArray(list) ? list : [];
        if (!account.familyMembers.length && !silent) {
          message.info("未获取到家庭圈成员");
        }
      }
      if (
        account.selectedFamilyId &&
        !account.familyMembers.some(
          (member) => member.familyMemNum === account.selectedFamilyId
        )
      ) {
        account.selectedFamilyId = null;
        persistAccounts();
      }
    } catch (error: any) {
      if (!silent) {
        const msg =
          error?.response?.data?.msg || "家庭圈成员获取失败，请稍后再试";
        message.error(msg);
      }
      account.familyMembers = [];
    } finally {
      account.familyLoading = false;
    }
  }

  async function handleTransferToggle(
    account: AccountState,
    event: Event | boolean
  ) {
    const checked = typeof event === "boolean"
      ? event
      : Boolean((event.target as HTMLInputElement)?.checked);
    account.transferEnabled = checked;
    if (checked) {
      await refreshFamilyMembers(account, { silent: true });
      if (!account.familyMembers.length) {
        message.warning(desktop ? "暂未获取到家庭圈成员" : "暂未获取到家庭圈成员，已恢复个人领取");
        account.transferEnabled = false;
        account.selectedFamilyId = null;
      }
    } else {
      account.selectedFamilyId = null;
    }
    persistAccounts();
  }

  function handleFamilySelect(account: AccountState, value?: string) {
    account.selectedFamilyId = value || null;
    persistAccounts();
  }

  async function handleLogin(account: AccountState) {
    if (!canSubmit(account)) {
      message.error("请填写正确的手机号并输入验证码");
      return;
    }
    try {
      account.loggingIn = true;
      const resp = await smsLogin(account.phone, account.code);
      if (resp.data?.status == 1) {
        account.cookies = resp.data?.cookies || [];
        account.smsSent = false;
        account.countdown.reset();
        const token = getAccessToken(account);
        if (token) {
          const profileResp = await fetchUserProfile(token);
          account.profile = profileResp.data?.data || null;
        } else {
          account.profile = null;
          message.warning("登录成功，但未获取到 access_token");
        }
        message.success("登录成功");
        if (account.transferEnabled) {
          await refreshFamilyMembers(account, { silent: true, force: true });
        }
      } else {
        account.cookies = [];
        const msg = resp.data?.msg || "登录失败，请检查验证码";
        message.error(msg);
      }
      persistAccounts();
    } catch (error: any) {
      account.cookies = [];
      const msg = error?.response?.data?.msg || "登录异常，请稍后重试";
      message.error(msg);
    } finally {
      account.loggingIn = false;
    }
  }

  async function handleManualToken(account: AccountState) {
    const rawInput = account.manualToken.trim();
    account.manualToken = rawInput;
    if (account.authMode !== "manual" || account.profile) {
      message.info(desktop ? "请先切换到TOKEN登录模式" : "请先切换到令牌登录模式");
      return;
    }
    const accessToken = extractAccessToken(rawInput);
    if (!accessToken) {
      message.error("未解析到有效的 access_token");
      return;
    }
    try {
      account.applyingToken = true;
      const resp = await applyManualToken(accessToken);
      if (resp.data?.status == 1) {
        const cookies =
          resp.data?.cookies && resp.data.cookies.length
            ? resp.data.cookies
            : [{ access_token: accessToken }];
        account.cookies = cookies;
        account.smsSent = false;
        account.countdown.reset();
        const token = getAccessToken(account);
        if (token) {
          const profileResp = await fetchUserProfile(token);
          if (profileResp.data?.data) {
            account.profile = profileResp.data.data;
            message.success(`${credential}验证成功`);
          } else {
            account.profile = null;
            const msg =
              profileResp.data?.msg || `${credential}已设置，获取用户信息失败`;
            message.warning(msg);
          }
        } else {
          account.profile = null;
          message.warning("未能解析到 access_token");
        }
        account.showLogin = false;
        if (account.transferEnabled) {
          await refreshFamilyMembers(account, { silent: true, force: true });
        }
        persistAccounts();
      } else {
        const msg = resp.data?.msg || `${credential}设置失败`;
        message.error(msg);
      }
    } catch (error: any) {
      const msg =
        error?.response?.data?.msg || `${credential}设置异常，请稍后重试`;
      message.error(msg);
    } finally {
      account.applyingToken = false;
    }
  }

  // 初次挂载时，即使资料读取失败，也沿用原家庭圈刷新顺序。
  async function loadInitialProfiles(accounts: readonly AccountState[]) {
    try {
      await Promise.all(
        accounts.map(async (account) => {
          const token = getAccessToken(account);
          if (!token) {
            account.profile = null;
            return;
          }
          try {
            const profileResp = await fetchUserProfile(token);
            account.profile = profileResp.data?.data || null;
          } catch (error) {
            console.warn("[auto-profile-token]", error);
          }
          if (account.transferEnabled) {
            await refreshFamilyMembers(account, { silent: true });
          }
        })
      );
    } catch (error) {
      console.warn("[auto-profile-token]", error);
    }
  }

  return {
    loadInitialProfiles, toggleLoginArea, setAuthMode, refreshFamilyMembers, handleTransferToggle,
    handleFamilySelect, handleLogin, handleManualToken,
  };
}

// 各页保留两处既有注册及其顺序。只有第一处同步刷新家庭圈。
export function watchAccountProfiles(
  accounts: Readonly<Ref<readonly AccountState[]>>,
  refreshFamilyMembers?: ReturnType<typeof useAccountLogin>["refreshFamilyMembers"]
) {
  watch(
    () => accounts.value.map((account) => getAccessToken(account)),
    async () => {
      await Promise.all(
        accounts.value.map(async (account) => {
          const token = getAccessToken(account);
          if (!token) {
            account.profile = null;
            return;
          }
          try {
            const profileResp = await fetchUserProfile(token);
            account.profile = profileResp.data?.data || null;
            if (refreshFamilyMembers && account.transferEnabled && account.profile) {
              await refreshFamilyMembers(account, { silent: true });
            }
          } catch (error) {
            console.warn("[auto-profile-token]", error);
          }
        })
      );
    }
  );
}
