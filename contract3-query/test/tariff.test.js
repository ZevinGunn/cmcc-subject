const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createTariffStore, diffTariffs, statusFor } = require("../tariff-store");
const { createTariffMonitor, buildSummary } = require("../tariff-sync");
const { normalize, plainText } = require("../tariff-api/fetch");

function item(overrides = {}) {
  return {
    code: "A1", name: "测试资费", price: "39元/月", onlineRaw: "2026-01-01", offlineRaw: "2026-12-31",
    scope: "个人", region: "北京", channel: "线上", resources: [{ label: "流量", value: "30GB" }],
    category: "个人资费", rangeTab: "北京资费", tariffType: "套餐", ...overrides,
  };
}

test("tariff diff detects add, removal, date and content changes", () => {
  const before = [item(), item({ code: "A2", name: "已消失" })].map((x) => require("../tariff-store").mergeItems([x])[0]);
  const after = [item({ offlineRaw: "2027-01-01", resources: [{ label: "流量", value: "40GB" }] }), item({ code: "A3", name: "新增" })].map((x) => require("../tariff-store").mergeItems([x])[0]);
  const diff = diffTariffs(after, before);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.changed.length, 1);
  assert.deepEqual(diff.changed[0].changes.map((x) => x.field), ["offlineRaw", "resources"]);
});

test("tariff status distinguishes online, pending and offline dates", () => {
  assert.equal(statusFor({ onlineRaw: "2026-11-01", offlineRaw: "2026-12-31" }, new Date("2026-11-06T00:00:00+08:00")), "online");
  assert.equal(statusFor({ onlineRaw: "2026-12-01", offlineRaw: "2026-12-31" }, new Date("2026-11-06T00:00:00+08:00")), "pending");
  assert.equal(statusFor({ onlineRaw: "2026-01-01", offlineRaw: "2026-11-01" }, new Date("2026-11-06T00:00:00+08:00")), "offline");
});

test("tariff store writes current, previous and change log atomically", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract3-tariff-"));
  const store = createTariffStore({ dataDir: dir });
  const first = store.saveSuccess({ province: "北京市", items: [item()], coverage: [], syncedAt: "2026-11-06T00:00:00.000Z" });
  assert.equal(first.firstRun, true);
  assert.equal(store.load().current.length, 1);
  const second = store.saveSuccess({ province: "北京市", items: [item({ price: "49元/月" })], coverage: [], syncedAt: "2026-11-06T02:00:00.000Z" });
  assert.equal(second.firstRun, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "tariffs-previous.json"))).items[0].price, "39元/月");
  assert.equal(store.load().changes.length, 1);
  const third = store.saveSuccess({ province: "北京市", items: [item({ price: "59元/月" })], coverage: [], syncedAt: "2026-11-06T04:00:00.000Z" });
  assert.equal(third.diff.changed.length, 1);
  assert.equal(store.load().changes.length, 2);
  assert.deepEqual(store.load().changes.map((change) => change.detectedAt), ["2026-11-06T02:00:00.000Z", "2026-11-06T04:00:00.000Z"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "tariffs-change-log.json"))).meta.count, 2);
});

test("tariff merge keeps source labels for filters", () => {
  const store = createTariffStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "contract3-labels-")) });
  const merged = store.mergeItems([item()])[0];
  assert.deepEqual(merged.categories, ["个人资费"]);
  assert.deepEqual(merged.rangeTabs, ["北京资费"]);
  assert.deepEqual(merged.tariffTypes, ["套餐"]);
});

test("tariff normalization keeps complete detail fields and removes markup", () => {
  const normalized = normalize({
    reportNo: "A9", name: "完整资费", fees: "500", feesUnit: "元/年",
    validPeriod: "12个月", duration: "无", unsubscribe: "营业厅、APP", responsibility: "无",
    otherContent: "<p>第一行</p><p>第二行</p>", rights: "会员权益", others: "补充说明",
    extraFees: "超出后 1 元/分钟", otherFees: "其他费用", applicablePeople: "个人",
    applicableArea: "北京", channel: "营业厅", onlineDay: "20250101", offineDay: "20301231",
    call: 200, data: 60, dataUnit: "GB", brandwidth: "1000M",
  }, { category: "个人资费", rangeTab: "北京资费", tariffType: "套餐" });
  assert.equal(normalized.validPeriod, "12个月");
  assert.equal(normalized.networkRequirement, "无");
  assert.equal(normalized.unsubscribe, "营业厅、APP");
  assert.equal(normalized.liability, "无");
  assert.equal(normalized.otherContent, "第一行\n第二行");
  assert.equal(normalized.rights, "会员权益");
  assert.deepEqual(normalized.resources, [
    { label: "国内通话", value: "200分钟" },
    { label: "国内通用流量", value: "60GB" },
    { label: "宽带", value: "1000M" },
    { label: "权益", value: "会员权益" },
  ]);
  assert.equal(plainText("<p>A</p><p>B</p>"), "A\nB");
});

test("tariff diff ignores fields absent from an older snapshot", () => {
  const before = createTariffStore().mergeItems([item()])[0];
  delete before.validPeriod;
  delete before.networkRequirement;
  const after = createTariffStore().mergeItems([item({ validPeriod: "12个月", networkRequirement: "无" })])[0];
  const diff = diffTariffs([after], [before]);
  assert.equal(diff.changed.length, 0);
});

test("tariff detail schema migration establishes a clean baseline", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract3-tariff-schema-"));
  const store = createTariffStore({ dataDir: dir });
  store.saveSuccess({ province: "北京市", items: [item({ liability: "" })], coverage: [], syncedAt: "2026-11-06T00:00:00.000Z" });
  fs.writeFileSync(path.join(dir, "tariffs-current.json"), JSON.stringify({
    meta: { province: "北京市", updatedAt: "2026-11-06T00:00:00.000Z" },
    items: store.load().current,
  }));
  const migrated = store.saveSuccess({ province: "北京市", items: [item({ liability: "无", validPeriod: "12个月" })], coverage: [], syncedAt: "2026-11-06T02:00:00.000Z" });
  assert.equal(migrated.diff.total, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "tariffs-current.json"))).meta.detailSchemaVersion, 2);
});

test("monitor skips overlapping runs and does not notify baseline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract3-monitor-"));
  const store = createTariffStore({ dataDir: dir });
  let resolveFetch;
  const fetcher = () => new Promise((resolve) => { resolveFetch = resolve; });
  let notifications = 0;
  const monitor = createTariffMonitor({ store, fetcher, notify: async () => { notifications += 1; }, logger: { error() {} } });
  const running = monitor.runOnce();
  assert.deepEqual(await monitor.runOnce(), { skipped: "running" });
  resolveFetch({ items: [item()], combos: [] });
  const first = await running;
  assert.equal(first.notification.skipped, "baseline");
  assert.equal(notifications, 0);
  assert.match(buildSummary({ added: [item()], removed: [], changed: [] }, "北京市"), /新增 1/);
});

test("change notification lists categories, details and direct query links", () => {
  const content = buildSummary({
    total: 3,
    added: [item({ code: "A2", name: "新增套餐", category: "个人资费" })],
    removed: [item({ code: "A3", name: "下架套餐", category: "政企资费" })],
    changed: [{
      ...item({ code: "A4", name: "变更套餐", category: "套餐" }),
      changes: [{ field: "price", label: "资费标准", before: "39元/月", after: "49元/月" }],
    }],
  }, "北京市", { queryUrl: "https://example.test/business" });
  assert.match(content, /查询地址：\[打开资费查询首页\]\(https:\/\/example\.test\/business\?type=tariff\)/);
  assert.match(content, /类目：个人资费 \/ 北京资费 \/ 套餐（1 项）/);
  assert.match(content, /类目：政企资费 \/ 北京资费 \/ 套餐（1 项）/);
  assert.match(content, /变更套餐（编号：A4）/);
  assert.match(content, /资费标准：39元\/月 → 49元\/月/);
  assert.match(content, /打开新增明细.*view=added/);
  assert.match(content, /打开消失\/下架明细.*view=removed/);
  assert.match(content, /打开内容或日期变更明细.*view=changed/);
});

test("change notification falls back to uncategorized and preserves long names", () => {
  const content = buildSummary({
    total: 1,
    added: [{ code: "LONG", name: "长文本" + "字".repeat(200) }],
    removed: [],
    changed: [],
  }, "北京市");
  assert.match(content, /类目：未分类（1 项）/);
  assert.match(content, /编号：LONG/);
  assert.ok(content.includes("长文本" + "字".repeat(200)));
});

test("monitor queries at 00 and 30 minutes without startup or manual-query drift", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tariff-clock-"));
  const previousDir = process.env.NOTIFICATION_HUB_DIR;
  process.env.NOTIFICATION_HUB_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.NOTIFICATION_HUB_DIR;
    else process.env.NOTIFICATION_HUB_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let time = Date.parse("2026-12-12T23:29:59.990+08:00");
  let pending;
  const attempts = [];
  t.mock.method(global, "setTimeout", (callback, delay) => {
    pending = { callback, delay };
    return { unref() {} };
  });
  t.mock.method(global, "clearTimeout", () => { pending = null; });
  const monitor = createTariffMonitor({
    now: () => new Date(time),
    store: createTariffStore({ dataDir: path.join(dir, "snapshots") }),
    fetcher: async () => { attempts.push(new Date(time).toISOString()); return { items: [item()], combos: [] }; },
    notify: async () => ({ sent: false }),
  });
  t.after(() => monitor.stop());
  const fireAt = async (iso) => {
    time = Date.parse(iso);
    pending.callback();
    await new Promise(resolve => setImmediate(resolve));
  };
  monitor.start();
  assert.equal(attempts.length, 0);
  assert.equal(pending.delay, 10);
  assert.equal(monitor.schedule.nextRunAt, "2026-12-12T15:30:00.000Z");
  await fireAt("2026-12-12T23:30:00+08:00");
  assert.equal(attempts.length, 1);
  await fireAt("2026-12-12T23:30:30+08:00");
  assert.equal(attempts.length, 1);
  time = Date.parse("2026-12-12T23:47:00+08:00");
  await monitor.runOnce();
  await fireAt("2026-12-12T23:59:59.999+08:00");
  assert.equal(attempts.length, 2);
  assert.equal(pending.delay, 1);
  await fireAt("2026-12-13T00:00:00+08:00");
  assert.deepEqual(attempts, ["2026-12-12T15:30:00.000Z", "2026-12-12T15:47:00.000Z", "2026-12-12T16:00:00.000Z"]);
  // A delayed event loop performs one query instead of replaying every missed slot.
  await fireAt("2026-12-13T01:05:00+08:00");
  assert.equal(attempts.length, 4);
  assert.equal(monitor.schedule.nextRunAt, "2026-12-12T17:30:00.000Z");
  monitor.stop();
  assert.equal(pending, null);
  assert.equal(monitor.schedule.nextRunAt, null);
});

test("monitor applies a changed query interval on clock boundaries and does not retry failures off schedule", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tariff-clock-config-"));
  const previousDir = process.env.NOTIFICATION_HUB_DIR;
  process.env.NOTIFICATION_HUB_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.NOTIFICATION_HUB_DIR;
    else process.env.NOTIFICATION_HUB_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const configure = minutes => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ services: { "tariff-change": { pollMinutes: minutes } } }));
  configure(30);
  let time = Date.parse("2026-12-12T10:29:00+08:00");
  let pending;
  let attempts = 0;
  t.mock.method(global, "setTimeout", (callback, delay) => { pending = { callback, delay }; return { unref() {} }; });
  t.mock.method(global, "clearTimeout", () => { pending = null; });
  const monitor = createTariffMonitor({ now: () => new Date(time), fetcher: async () => { attempts++; throw new Error("network unavailable"); }, logger: { error() {} } });
  t.after(() => monitor.stop());
  const fireAt = async iso => { time = Date.parse(iso); pending.callback(); await new Promise(resolve => setImmediate(resolve)); };
  monitor.start();
  configure(60);
  await fireAt("2026-12-12T10:29:30+08:00");
  assert.equal(monitor.schedule.intervalMinutes, 60);
  await fireAt("2026-12-12T10:30:00+08:00");
  assert.equal(attempts, 0);
  await fireAt("2026-12-12T11:00:00+08:00");
  assert.equal(attempts, 1);
  await fireAt("2026-12-12T11:00:30+08:00");
  assert.equal(attempts, 1);
  configure(30);
  await fireAt("2026-12-12T11:01:00+08:00");
  assert.equal(monitor.schedule.nextRunAt, "2026-12-12T03:30:00.000Z");
  await fireAt("2026-12-12T11:30:00+08:00");
  assert.equal(attempts, 2);
});

test("full change notification retains every item, field, and multiline before/after value", () => {
  const changed = Array.from({ length: 11 }, (_, index) => item({
    code: 'FULL-' + index,
    name: '完整名称' + index + '名'.repeat(120),
    changes: Array.from({ length: 6 }, (_, field) => ({
      field: 'field' + field, label: '字段' + field,
      before: '旧值' + index + '-' + field + '\n' + '旧内容'.repeat(100) + '旧尾部',
      after: '新值' + index + '-' + field + '\n' + '新内容'.repeat(100) + '新尾部',
    })),
  }));
  const added = Array.from({ length: 8 }, (_, index) => item({ code: 'ADD-' + index, name: '新增' + index }));
  const removed = Array.from({ length: 8 }, (_, index) => item({ code: 'REMOVE-' + index, name: '下架' + index }));
  const content = buildSummary({ added, removed, changed, total: 27 }, '北京市');
  assert.ok(Buffer.byteLength(content) > 24000);
  for (const tariff of [...added, ...removed, ...changed]) {
    assert.ok(content.includes(tariff.name), tariff.name);
    assert.ok(content.includes(tariff.code), tariff.code);
    for (const change of tariff.changes || []) {
      assert.ok(content.includes(change.before));
      assert.ok(content.includes(change.after));
    }
  }
  assert.doesNotMatch(content, /其余.*请打开|…/);
});
