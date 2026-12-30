import { message } from "ant-design-vue";
import type { AccountDraft, AccountRow } from "@/types/account";
import { getTokenText } from "@/composables/useAccountLogin";

type AccountState = AccountRow<AccountDraft>;

export function useTokenCopy(persistAccounts: () => void, element: "input" | "textarea") {
  function legacyCopy(text: string) {
    const input = document.createElement(element);
    input.value = text;
    input.style.position = "absolute";
    input.style.left = "-9999px";
    if (element === "textarea") {
      input.style.top = "0";
      input.setAttribute("readonly", "readonly");
    }
    document.body.appendChild(input);
    try {
      input.select();
      input.setSelectionRange(0, text.length);
      return document.execCommand("copy");
    } finally {
      input.value = "";
      document.body.removeChild(input);
    }
  }

  async function copyText(tokenText: string, successMessage: string) {
    if (!tokenText) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(tokenText);
      } else {
        const ok = legacyCopy(tokenText);
        if (!ok) throw new Error("fallback failed");
      }
      message.success(successMessage);
      persistAccounts();
    } catch (error) {
      message.error("复制失败，请手动复制");
    }
  }

  function copyToken(account: AccountState) {
    return copyText(getTokenText(account), "复制成功");
  }

  return { copyToken, copyText };
}
