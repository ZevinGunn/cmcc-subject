// 经典脚本按 HTML 顺序加载，页面只管理展示和本页的环境参数。
const noticeApi = (() => {
  async function request(url) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error((await response.text()) || "请求失败");
    }
    return response;
  }

  async function json(url) {
    return (await request(url)).json();
  }

  async function text(url) {
    return (await request(url)).text();
  }

  async function isGray() {
    try {
      const data = await json("/api/health");
      return typeof data.env === "string" && data.env.toLowerCase() === "gray";
    } catch {
      // 健康检查不可用时沿用页面默认环境，继续初始化。
      return false;
    }
  }

  function normalizeBase64(value) {
    const trimmed = String(value || "").trim();
    const noSpace = trimmed.replace(/\s+/g, "");
    if (!noSpace) return "";
    if (/^[A-Za-z0-9+/=]+$/.test(noSpace)) {
      return noSpace;
    }
    const urlSafe = noSpace.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/=]+$/.test(urlSafe)) {
      return noSpace;
    }
    const padding = urlSafe.length % 4;
    if (padding === 2) return `${urlSafe}==`;
    if (padding === 3) return `${urlSafe}=`;
    if (padding === 1) return `${urlSafe}===`;
    return urlSafe;
  }

  function isBase64Like(value) {
    const normalized = normalizeBase64(value);
    return Boolean(normalized && /^[A-Za-z0-9+/=]+$/.test(normalized));
  }

  function base64ToBytes(base64) {
    const normalized = normalizeBase64(base64);
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  return Object.freeze({ json, text, isGray, isBase64Like, base64ToBytes });
})();
