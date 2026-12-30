import { ref, computed, watch, type Ref } from "vue";
import { message } from "ant-design-vue";
import { fetchProducts, PRODUCT_PHASE_LABEL, PRODUCT_PHASE_LIST, type ProductItem } from "@/services/auth";
import type { AccountDraft, AccountRow } from "@/types/account";

type AccountState = AccountRow<AccountDraft>;
export const DEFAULT_PRODUCT_ID = 3442;
const DEFAULT_PHASE = "2";

function resolveDefaultProductId(list: ProductItem[]) {
  return (
    list.find((item) => item.id === DEFAULT_PRODUCT_ID)?.id ??
    list[0]?.id ??
    null
  );
}

export function filterProductOption(input: string, option: any) {
  const text = option?.label || option?.children || "";
  return text.toLowerCase().includes(input.toLowerCase());
}

export interface DesktopRestriction {
  isStarDayDate: () => boolean;
  isStarDayMode: Readonly<Ref<boolean>>;
}

export function useProductCatalog(
  accounts: Readonly<Ref<readonly AccountState[]>>,
  persistAccounts: () => void,
  desktop?: DesktopRestriction
) {
  const products = ref<ProductItem[]>([]);
  const productGroups = ref<Record<string, ProductItem[]>>({});
  const currentPhase = ref(DEFAULT_PHASE);
  const loadingProducts = ref(false);

  function clearRegularProductSelections() {
    accounts.value.forEach((account) => {
      account.selectedProductId = null;
      account.transferEnabled = false;
      account.selectedFamilyId = null;
    });
  }

  function getFallbackProductId(list?: ProductItem[]) {
    if (desktop?.isStarDayDate()) {
      return null;
    }
    const sourceList = list ?? products.value;
    return resolveDefaultProductId(sourceList) ?? DEFAULT_PRODUCT_ID;
  }

  async function loadProductsByPhase(phase: string) {
    if (desktop?.isStarDayDate()) {
      products.value = [];
      return;
    }
    if (productGroups.value[phase]) {
      products.value = productGroups.value[phase];
      return;
    }
    try {
      loadingProducts.value = true;
      const resp = await fetchProducts(phase);
      if (resp.data?.status == 1) {
        const list = resp.data?.data?.prodList || [];
        console.log(list);
        productGroups.value[phase] = list;
        products.value = list;
      } else {
        message.error(resp.data?.msg || `权益列表(${phase})获取失败`);
        products.value = [];
      }
    } catch (error) {
      message.error("权益列表获取失败，请稍后再试");
      products.value = [];
    } finally {
      loadingProducts.value = false;
    }
  }

  function handleProductChange(account: AccountState, value: number) {
    if (desktop?.isStarDayDate()) {
      account.selectedProductId = null;
      persistAccounts();
      return;
    }
    account.selectedProductId = value;
    persistAccounts();
  }

  const phaseOptions = computed(() =>
    PRODUCT_PHASE_LIST.map((phase) => ({
      value: phase,
      label: PRODUCT_PHASE_LABEL[phase],
    }))
  );

  const filteredProductsByPhase = computed(() => {
    if (desktop?.isStarDayMode.value) {
      return [];
    }
    const phase = currentPhase.value;
    return productGroups.value[phase] || [];
  });

  function fillMissingSelections() {
    const defaultId = getFallbackProductId(products.value);
    accounts.value.forEach((account) => {
      if (!account.selectedProductId && defaultId) {
        account.selectedProductId = defaultId;
      }
    });
  }

  function syncSelections(list: ProductItem[]) {
    const defaultId = resolveDefaultProductId(list);
    accounts.value.forEach((account) => {
      if (!list.some((item) => item.id === account.selectedProductId)) {
        account.selectedProductId = defaultId;
      }
    });
    persistAccounts();
  }

  function clearIfRestricted() {
    if (!desktop?.isStarDayDate()) return false;
    clearRegularProductSelections();
    persistAccounts();
    return true;
  }

  // 保持页面中商品、账号资料和分类三个监听器的注册顺序。
  function watchProducts() {
    watch(products, (list) => {
      if (clearIfRestricted() || !list.length) return;
      syncSelections(list);
    });
  }

  function watchPhase() {
    watch(currentPhase, (phase) => {
      if (clearIfRestricted()) return;
      loadProductsByPhase(phase).then(() => {
        syncSelections(productGroups.value[phase] || []);
      });
    });
  }

  async function handlePhaseChange(value: string) {
    if (clearIfRestricted() || currentPhase.value === value) return;
    currentPhase.value = value;
    await loadProductsByPhase(value);
    syncSelections(productGroups.value[value] || []);
  }

  return {
    products, currentPhase, loadingProducts, phaseOptions, filteredProductsByPhase, fillMissingSelections,
    getFallbackProductId, loadProductsByPhase, handlePhaseChange, handleProductChange,
    watchProducts, watchPhase, clearRegularProductSelections,
  };
}
