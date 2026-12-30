const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = file => fs.readFileSync(path.join(__dirname, "../public", file), "utf8");
const detail = "https://example.invalid/notice";
const element = () => ({ value: "", addEventListener() {}, appendChild() {} });

// 按真实 HTML 顺序加载本站脚本，禁止访问外部服务。
async function openPage(name, env, response) {
  const calls = [];
  const elements = {};
  const ctx = vm.createContext({
    URL, URLSearchParams, atob,
    window: { location: { href: "https://example.invalid/?url=" + encodeURIComponent(detail) } },
    document: {
      getElementById: id => (elements[id] ??= element()),
      createElement: element,
      querySelectorAll: () => [],
    },
    async fetch(url) {
      calls.push(url);
      if (url !== "/api/health") return response;
      if (!env) throw new Error("offline");
      return { ok: true, json: async () => ({ env }) };
    },
  });
  for (const [, file] of read(name + ".html").matchAll(/<script src="\/([^"]+)"/g)) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  await new Promise(resolve => setImmediate(resolve));
  return { calls, elements, ctx };
}

for (const env of ["GrAy", "formal", null]) {
  test("列表和工具的环境判断及查询顺序 " + env, async () => {
    const { calls, elements, ctx } = await openPage("index", env, {
      ok: true, json: async () => ({ parsedBody: { rspBody: [], retCode: "ok" } }),
    });
    assert.deepEqual(calls, ["/api/health", "/api/announcements"]);
    assert.equal(elements["result-meta"].textContent, "完成 (ok)");
    assert.equal(vm.runInContext("RESP_KEY === GRAY_KEYS.respKey", ctx), env === "GrAy");
    const tools = await openPage("tools", env);
    assert.deepEqual(tools.calls, ["/api/health"]);
    for (const check of ["RESP_KEY === GRAY_KEYS.respKey", "REQ_KEY === GRAY_KEYS.reqKey"]) {
      assert.equal(vm.runInContext(check, tools.ctx), env === "GrAy");
    }
  });
}

test("列表保留 HTTP 错误正文或使用缺省错误", async () => {
  for (const text of ["", "unavailable"]) {
    const { elements } = await openPage("index", null, { ok: false, text: async () => text });
    assert.ok(elements["result-meta"].textContent.endsWith(text || "请求失败"));
  }
});

test("详情只请求文本，失败时显示原有提示", async () => {
  for (const ok of [true, false]) {
    const { calls, elements } = await openPage("detail", null, { ok, text: async () => "<p>内容</p>" });
    assert.deepEqual(calls, ["/api/detail?url=" + encodeURIComponent(detail)]);
    assert.ok(elements["detail-frame"].srcdoc.includes(ok ? "<p>内容</p>" : "详情内容加载失败"));
  }
});

test("浏览器端 HTTP 和环境探测只由 notice-api.js 负责", () => {
  for (const page of ["app.js", "tools.js", "detail.js"]) {
    assert.doesNotMatch(read(page), /function (normalizeBase64|base64ToBytes|isBase64Like)\b/, page);
    assert.doesNotMatch(read(page), /\bfetch\s*\(|\/api\/health/, page);
  }
});

for (const name of ["index", "tools"]) {
  test(name + " 识别标准、无补位、带空白和 URL 安全的 Base64，保留无效输入行为", async () => {
    const { ctx } = await openPage(name, "formal", { ok: false, text: async () => "" });
    const { base64ToBytes, isBase64Like } = vm.runInContext("noticeApi", ctx);
    for (const [text, expected] of [
      [" YW Jj\n", [97, 98, 99]], ["YQ==", [97]], ["YQ", [97]], ["-_8", [251, 255]], ["_w", [255]],
    ]) {
      assert.equal(isBase64Like(text), true);
      assert.deepEqual(Array.from(base64ToBytes(text)), expected);
    }
    for (const text of [null, "", "  ", "hello?"]) assert.equal(isBase64Like(text), false);
    assert.throws(() => base64ToBytes("hello?"));
    assert.throws(() => base64ToBytes("a"));
  });
}
