"use strict";
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const { sendEvent, serviceConfig } = require('../project-manager/notification-bridge.cjs');
const { fetchProvince } = require("./tariff-api/fetch");
const { createTariffStore } = require("./tariff-store");
const PUSH_URL = "https://www.pushplus.plus/send";
const DEFAULT_QUERY_URL = "https://contracts.1008086.xyz/";
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
function parseEnvFile(file) {
  try {
    return Object.fromEntries(fs.readFileSync(file, "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && line.includes("=")).map((line) => {
      const [key, ...rest] = line.replace(/^export\s+/, "").split("=");
      return [key.trim(), rest.join("=").trim().replace(/^['"]|['"]$/g, "")];
    }));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}
function pushToken({ env = process.env, envFile = path.resolve(__dirname, "../qqtlocal-rights/.env") } = {}) {
  const values = { ...parseEnvFile(envFile), ...env };
  if (["0", "false", "off", "no"].includes(String(values.PUSHPLUS_ENABLED || "1").toLowerCase())) return "";
  return String(values.PUSHPLUS_TOKEN || "").trim();
}
function postJson(url, body, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = JSON.stringify(body);
    const req = https.request({ hostname: target.hostname, path: target.pathname + target.search, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch { reject(new Error("PushPlus 返回非 JSON（HTTP " + res.statusCode + "）")); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("PushPlus 请求超时")));
    req.on("error", reject);
    req.end(payload);
  });
}
function queryUrl(view = "current", base = process.env.TARIFF_QUERY_URL || DEFAULT_QUERY_URL) {
  try {
    const target = new URL(String(base || DEFAULT_QUERY_URL));
    target.searchParams.set("type", "tariff");
    if (view !== "current") target.searchParams.set("view", view);
    return target.toString();
  } catch {
    const target = new URL(DEFAULT_QUERY_URL);
    target.searchParams.set("type", "tariff");
    if (view !== "current") target.searchParams.set("view", view);
    return target.toString();
  }
}

function itemCategories(item = {}) {
  const values = [
    ...(Array.isArray(item.categories) ? item.categories : []),
    ...(Array.isArray(item.rangeTabs) ? item.rangeTabs : []),
    ...(Array.isArray(item.tariffTypes) ? item.tariffTypes : []),
    item.category, item.rangeTab, item.tariffType,
  ];
  const unique = [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))];
  return unique.length ? unique : ["未分类"];
}

function displayValue(value) {
  let text;
  if (Array.isArray(value)) {
    text = value.map((entry) => typeof entry === "object" && entry !== null
      ? [entry.label, entry.value].filter(Boolean).join("：")
      : String(entry)).filter(Boolean).join("、");
  } else if (value && typeof value === "object") text = JSON.stringify(value);
  else text = String(value ?? "");
  return text.replace(/\r\n?/g, "\n").trim();
}

function itemLabel(item) {
  const name = displayValue(item.name || "未命名资费");
  const code = String(item.code || item.key || "").trim();
  return code ? `${name}（编号：${code}）` : name;
}

function groupedChanges(items) {
  const groups = new Map();
  for (const item of items || []) {
    const category = itemCategories(item).join(" / ");
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(item);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right, "zh-CN"));
}

function sectionSummary(label, view, items, baseUrl) {
  if (!items.length) return [];
  const lines = [`【${label}】共 ${items.length} 项 · [打开${label}明细](${queryUrl(view, baseUrl)})`];
  for (const [category, categoryItems] of groupedChanges(items)) {
    lines.push(`- 类目：${category}（${categoryItems.length} 项）`);
    for (const item of categoryItems) {
      lines.push(`  - ${itemLabel(item)}`);
      if (view === "changed") {
        const changes = (item.changes || []).filter((change) => displayValue(change.before) || displayValue(change.after));
        for (const change of changes) {
          lines.push(`    - ${change.label || change.field}：${displayValue(change.before) || "空"} → ${displayValue(change.after) || "空"}`);
        }
      }
    }
  }
  return lines;
}

function buildSummary(diff, province, { queryUrl: baseUrl } = {}) {
  const total = diff.total ?? diff.added.length + diff.removed.length + diff.changed.length;
  const counts = [
    diff.added.length && `新增 ${diff.added.length}`,
    diff.removed.length && `消失/下架 ${diff.removed.length}`,
    diff.changed.length && `内容或日期变更 ${diff.changed.length}`,
  ].filter(Boolean);
  const lines = [
    `中国移动资费变化提醒（${province || "北京市"}）`,
    `共 ${total} 项变化：${counts.join("，") || "无"}`,
    `查询地址：[打开资费查询首页](${queryUrl("current", baseUrl)})`,
  ];
  lines.push(...sectionSummary("新增", "added", diff.added, baseUrl));
  lines.push(...sectionSummary("消失/下架", "removed", diff.removed, baseUrl));
  lines.push(...sectionSummary("内容或日期变更", "changed", diff.changed, baseUrl));
  return lines.join("\n");
}

async function notifyDiff(diff, { province, token = pushToken(), post = postJson } = {}) {
  if (diff.total && post === postJson) {
    const titleParts = [diff.added.length && `新增 ${diff.added.length}`, diff.removed.length && `下架 ${diff.removed.length}`, diff.changed.length && `变更 ${diff.changed.length}`].filter(Boolean);
    const managed = await sendEvent('tariff-change', { title: '资费变化提醒：' + titleParts.join('、'), content: buildSummary(diff, province) });
    if (managed !== null) return { sent: !!managed.accepted, queued: !!managed.accepted, skipped: managed.skipped };
  }
  if (!diff.total || !token) return { sent: false, skipped: !diff.total ? "no-change" : "no-token" };
  const titleParts = [
    diff.added.length && `新增 ${diff.added.length}`,
    diff.removed.length && `下架 ${diff.removed.length}`,
    diff.changed.length && `变更 ${diff.changed.length}`,
  ].filter(Boolean);
  const result = await post(PUSH_URL, {
    token,
    title: "资费变化提醒：" + titleParts.join("、"),
    content: buildSummary(diff, province),
    template: "markdown",
    channel: "wechat",
  });
  if (result.body?.code !== 200) throw new Error("PushPlus 拒绝请求，业务码 " + (result.body?.code ?? "未知"));
  return { sent: true };
}
function createTariffMonitor({
  province = process.env.TARIFF_PROVINCE || "北京市",
  intervalMs = Number(process.env.TARIFF_SYNC_INTERVAL_MS || DEFAULT_INTERVAL_MS),
  fetcher = fetchProvince,
  store = createTariffStore(),
  notify = notifyDiff,
  logger = console,
  now = () => new Date(),
} = {}) {
  let timer = null;
  let running = false;
  let lastTickAt = 0;
  let nextRunAt = null;
  async function runOnce() {
    if (running) return { skipped: "running" };
    running = true;
    try {
      const result = await fetcher(province);
      if (!result || !Array.isArray(result.items) || !Array.isArray(result.combos) || result.combos.some((combo) => combo.error)) throw new Error("资费接口返回不完整，保留上一份快照");
      const saved = store.saveSuccess({ province, items: result.items, coverage: result.combos, syncedAt: now().toISOString() });
      const notification = saved.firstRun ? { sent: false, skipped: "baseline" } : await notify(saved.diff, { province });
      return { ...saved, notification };
    } catch (error) {
      logger.error?.("[tariff] 同步失败：" + error.message);
      return { error };
    } finally {
      running = false;
    }
  }
  function currentInterval() {
    try { return (serviceConfig('tariff-change')?.pollMinutes || intervalMs / 60000) * 60000; }
    catch { logger.error?.('[tariff] 统一推送配置不可读，沿用原查询间隔'); return intervalMs; }
  }
  function schedule() {
    const time = now().getTime();
    const interval = currentInterval();
    nextRunAt = time + interval - (time + CHINA_OFFSET_MS) % interval;
    timer = setTimeout(() => {
      const time = now().getTime();
      const interval = currentInterval();
      const isDue = Math.floor((time + CHINA_OFFSET_MS) / interval) > Math.floor((lastTickAt + CHINA_OFFSET_MS) / interval);
      lastTickAt = time;
      if (isDue) void runOnce();
      schedule();
    }, Math.min(nextRunAt - time, 30000));
    timer.unref?.();
  }
  function start({ immediate = false } = {}) {
    if (timer) return;
    lastTickAt = now().getTime();
    if (immediate) void runOnce();
    schedule();
  }
  function stop() { if (timer) clearTimeout(timer); timer = null; nextRunAt = null; }
  return { runOnce, start, stop, get running() { return running; }, intervalMs, province,
    get schedule() { return { type: 'wall-clock', timezone: 'Asia/Shanghai', intervalMinutes: currentInterval() / 60000, nextRunAt: nextRunAt === null ? null : new Date(nextRunAt).toISOString() }; } };

}
module.exports = { createTariffMonitor, notifyDiff, buildSummary, pushToken, postJson, itemCategories, queryUrl, DEFAULT_INTERVAL_MS };
