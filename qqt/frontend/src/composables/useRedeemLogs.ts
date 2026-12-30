import { message } from "ant-design-vue";
import dayjs from "dayjs";
import { ref } from "vue";

const LOG_STORAGE_KEY = "qqt-redeem-logs";

interface RedeemLog {
  id: number;
  phone: string;
  productName: string;
  success: boolean;
  msg: string;
  time: string;
}

export function useRedeemLogs() {
  // 每个页面持有独立列表，只有显式恢复时才读取共享存储。
  const redeemLogs = ref<RedeemLog[]>([]);

  function restoreLogs() {
    try {
      const raw = localStorage.getItem(LOG_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        redeemLogs.value = parsed;
      }
    } catch (error) {
      console.warn("[logs] restore error", error);
    }
  }

  function persistLogs() {
    localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(redeemLogs.value));
  }

  function appendRedeemLog(
    account: { id: number; phone: string },
    product: { qyName: string } | undefined,
    success: boolean,
    msg: string
  ) {
    const entry: RedeemLog = {
      id: account.id,
      phone: account.phone || `账号 ${account.id}`,
      productName: product?.qyName || "",
      success,
      msg,
      time: dayjs().format("YYYY-MM-DD HH:mm:ss"),
    };
    redeemLogs.value.unshift(entry);
    redeemLogs.value = redeemLogs.value.slice(0, 100);
    persistLogs();
  }

  function clearLogs() {
    redeemLogs.value = [];
    persistLogs();
    message.success("已清空领取日志");
  }

  return { redeemLogs, restoreLogs, appendRedeemLog, clearLogs };
}
