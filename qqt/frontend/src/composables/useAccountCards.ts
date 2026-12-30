import type { Ref } from "vue";
import { message, Modal as AModal } from "ant-design-vue";
import { useCountdown } from "@/composables/useCountdown";
import { getAccountLabel } from "@/composables/useAccountLogin";
import { useProductCatalog, type DesktopRestriction } from "@/composables/useProductCatalog";
import type { AccountDraft, AccountRow, HomeAccountDraft } from "@/types/account";

const STORAGE_KEY = "qqt-login-accounts";

type AccountState = AccountRow<AccountDraft>;
type SavedAccount = Partial<Pick<HomeAccountDraft,
  "id" | "phone" | "selectedProductId" | "cookies" | "loungeCookies" | "locked" |
  "showLogin" | "authMode" | "transferEnabled" | "selectedFamilyId"
>>;

function serializeAccount(account: AccountState & Pick<SavedAccount, "loungeCookies">) {
  return {
    id: account.id,
    phone: account.phone,
    selectedProductId: account.selectedProductId,
    cookies: account.cookies,
    ...("loungeCookies" in account ? { loungeCookies: account.loungeCookies } : {}),
    locked: account.locked,
    showLogin: account.showLogin,
    authMode: account.authMode,
    transferEnabled: account.transferEnabled,
    selectedFamilyId: account.selectedFamilyId,
  };
}

interface CardOptions<Row extends AccountState> {
  lockedByDefault: boolean;
  createRow: (draft: AccountDraft, saved: SavedAccount) => Row;
  desktop?: DesktopRestriction;
}

export function useAccountCards<Row extends AccountState>(
  accounts: Ref<Row[]>,
  { lockedByDefault, createRow, desktop }: CardOptions<Row>
) {
  let accountId = 1;
  const catalog = useProductCatalog(accounts, persistAccounts, desktop);
  const { getFallbackProductId } = catalog;

  function createAccount(defaultId?: number | null, saved?: SavedAccount): Row {
    const countdown = useCountdown(60);
    const locked = lockedByDefault && saved?.locked !== false;
    let selectedProductId: number | null;
    if (saved !== undefined) {
      const fallbackId = getFallbackProductId();
      selectedProductId = locked ? fallbackId : saved.selectedProductId ?? fallbackId;
      if (desktop?.isStarDayDate()) selectedProductId = null;
    } else {
      selectedProductId = desktop?.isStarDayDate() ? null : defaultId ?? getFallbackProductId();
    }

    return createRow({
      id: saved?.id || accountId++,
      phone: saved?.phone || "",
      code: "",
      sending: false,
      loggingIn: false,
      smsSent: false,
      profile: null,
      cookies: saved?.cookies || [],
      countdown,
      selectedProductId,
      redeeming: false,
      locked,
      showLogin: typeof saved?.showLogin === "boolean" ? saved.showLogin : true,
      manualToken: "",
      applyingToken: false,
      authMode: saved?.authMode === "manual" ? "manual" : "sms",
      transferEnabled: saved !== undefined && !desktop?.isStarDayDate() ? Boolean(saved.transferEnabled) : false,
      familyMembers: [],
      familyLoading: false,
      selectedFamilyId: saved !== undefined && !desktop?.isStarDayDate() ? saved.selectedFamilyId || null : null,
    }, saved ?? {});
  }

  function persistAccounts() {
    const payload = accounts.value.map((account) => serializeAccount(account));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  }

  function restoreAccounts() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.length) return;
      accounts.value = parsed.map(item => {
        if (item == null) throw new TypeError("缺少账号数据");
        return createAccount(undefined, item);
      });
      accountId = Math.max(...accounts.value.map(row => row.id)) + 1;
    } catch (error) {
      console.warn("[storage] restore error", error);
    }
  }

  function addAccount(defaultProductId?: number) {
    const initialProductId = desktop?.isStarDayDate()
      ? undefined
      : defaultProductId ?? getFallbackProductId();
    accounts.value.unshift(createAccount(initialProductId));
    message.info("已新增账号卡片");
    persistAccounts();
  }

  function removeAccount(id: number) {
    accounts.value = accounts.value.filter((item) => item.id !== id);
    message.success("已移除账号卡片");
    persistAccounts();
  }

  function confirmRemoveAccount(account: AccountState) {
    const label = getAccountLabel(account);
    AModal.confirm({
      title: "确认移除账号",
      content: `确定要移除 ${label} 吗？移除后需要重新登录。`,
      okText: "确认移除",
      cancelText: "取消",
      onOk: () => removeAccount(account.id),
    });
  }

  function clearCachedAccounts() {
    localStorage.removeItem(STORAGE_KEY);
    const productId = desktop?.isStarDayDate() ? undefined : getFallbackProductId();
    accounts.value = [createAccount(productId)];
    message.success("已清除本地缓存");
  }

  accounts.value = [createAccount()];
  return { catalog, addAccount, confirmRemoveAccount, restoreAccounts, persistAccounts, clearCachedAccounts };
}
