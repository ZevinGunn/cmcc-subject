// 仅处理请求顶层字段。保留数字 0、布尔值及嵌套对象。
export function compactPayload(payload = {}) {
  return Object.fromEntries(
    Object.entries(payload)
      .map(([key, value]) => [key, typeof value === "string" ? value.trim() : value])
      .filter(([, value]) => value !== "" && value != null)
  );
}
