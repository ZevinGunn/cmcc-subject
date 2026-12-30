import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = process.argv[2];
if (!sourcePath) throw new Error("用法：node scripts/import_beijing_telecom.mjs <北京电信 app.js>");

const source = await readFile(sourcePath, "utf8");
const sourceUrl = "https://wapbj.189.cn/echnwap/static/js/app.88d2c7c0.js";
const referenceUrl = "https://wapbj.189.cn/echnwap/starCardOldUserLottery";
const fetchedAt = new Date().toISOString();
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const groupPattern = /systemName:\"([^\"]*)\",links:\[([\s\S]*?)\]/g;
const linkPattern = /linkName:\"([^\"]*)\",linkUrl:\"([^\"]*)\"/g;
const routePattern = /\{path:\"([^\"]+)\",name:\"([^\"]*)\"/g;
const records = [];
let groupMatch;
let groupIndex = 0;
while ((groupMatch = groupPattern.exec(source))) {
  groupIndex += 1;
  const systemName = groupMatch[1];
  let linkMatch;
  let linkIndex = 0;
  linkPattern.lastIndex = 0;
  while ((linkMatch = linkPattern.exec(groupMatch[2]))) {
    linkIndex += 1;
    const name = linkMatch[1];
    const url = linkMatch[2];
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "wapbj.189.cn" || !parsed.pathname.startsWith("/echnwap/")) {
      throw new Error(`发现非北京电信页面地址：${url}`);
    }
    const id = `ctbj-${String(records.length + 1).padStart(3, "0")}`;
    records.push({
      id,
      row: records.length + 1,
      systemName,
      systemIndex: groupIndex,
      systemEntry: `${systemName}（第 ${groupIndex} 组）`,
      name,
      path: parsed.pathname.replace(/^\/echnwap\//, "/"),
      url,
      sourceIndex: linkIndex,
    });
  }
}
if (!records.length) throw new Error("未从脚本中提取到 systemName/links/linkName/linkUrl 配置");

const configuredRouteCount = records.length;
const configuredPaths = new Set(records.map((item) => item.path));
const routerRoutes = new Map();
let routeMatch;
let routerIndex = 0;
while ((routeMatch = routePattern.exec(source))) {
  routerIndex += 1;
  const [, routePath, routeName] = routeMatch;
  const current = routerRoutes.get(routePath) || { path: routePath, names: [], sourceIndex: routerIndex };
  if (routeName && !current.names.includes(routeName)) current.names.push(routeName);
  routerRoutes.set(routePath, current);
}
const routerOnlyRoutes = [...routerRoutes.values()].filter((item) => !configuredPaths.has(item.path));
const routerSystemIndex = groupIndex + 1;
for (const route of routerOnlyRoutes) {
  const url = `https://wapbj.189.cn/echnwap${route.path}`;
  const name = route.names.join(" / ") || route.path;
  records.push({
    id: `ctbj-${String(records.length + 1).padStart(3, "0")}`,
    row: records.length + 1,
    systemName: "前端路由配置",
    systemIndex: routerSystemIndex,
    systemEntry: `前端路由配置（第 ${routerSystemIndex} 组）`,
    name,
    path: route.path,
    url,
    sourceIndex: route.sourceIndex,
    sourceType: "Vue Router",
    routeNames: route.names,
  });
}

const systems = [...new Map(records.map((item) => [item.systemIndex, {
  systemIndex: item.systemIndex,
  systemName: item.systemName,
  count: records.filter((value) => value.systemIndex === item.systemIndex).length,
}])).values()];
const urlCounts = new Map();
for (const item of records) urlCounts.set(item.url, (urlCounts.get(item.url) || 0) + 1);
for (const item of records) item.duplicateCount = urlCounts.get(item.url);

const data = {
  schemaVersion: 1,
  type: "telecom-beijing",
  label: "北京电信业务",
  meta: {
    sourceUrl,
    referenceUrl,
    fetchedAt,
    sourceSha256,
    systemCount: systems.length,
    configuredRoutes: configuredRouteCount,
    uniqueUrls: urlCounts.size,
    duplicateConfiguredRoutes: records.filter((item) => item.duplicateCount > 1).length,
    routerRouteMatches: routerIndex,
    routerUniquePaths: routerRoutes.size,
    routerOnlyPaths: routerOnlyRoutes.length,
    totalRecords: records.length,
  },
  systems,
  routes: records,
};

const dataPath = path.join(root, "data", "beijing-telecom.json");
const docsDir = path.join(root, "docs", "北京电信业务路径20261121");
await mkdir(docsDir, { recursive: true });
await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);

const markdown = [
  "# 北京电信业务路径汇总",
  "",
  `- 来源脚本：[app.88d2c7c0.js](${sourceUrl})`,
  `- 参考页面：[星卡老用户抽奖](${referenceUrl})`,
  `- 抓取时间：${fetchedAt}`,
  `- 脚本 SHA-256：\`${sourceSha256}\``,
  `- 配置系统：${systems.length} 个`,
  `- 汇总记录：${records.length} 条（业务配置 ${records.length - routerOnlyRoutes.length} 条，路由配置补充 ${routerOnlyRoutes.length} 条）`,
  `- Vue Router 路由：${routerIndex} 条配置、${routerRoutes.size} 个唯一路径`,
  `- 唯一页面 URL：${urlCounts.size} 个`,
  `- 重复配置记录：${records.filter((item) => item.duplicateCount > 1).length} 条`,
  "",
  "## 系统汇总",
  "",
  "| 组序号 | systemName | 配置条数 |",
  "| ---: | --- | ---: |",
  ...systems.map((item) => `| ${item.systemIndex} | ${item.systemName} | ${item.count} |`),
  "",
  "## 页面明细",
  "",
  "| 序号 | systemName | name | 页面路径 | 完整访问地址 | 来源 | 重复配置数 |",
  "| ---: | --- | --- | --- | --- | --- | ---: |",
  ...records.map((item) => `| ${item.row} | ${item.systemName} | ${item.name} | \`${item.path}\` | [打开页面](${item.url}) | ${item.sourceType || "业务链接配置"} | ${item.duplicateCount} |`),
  "",
  "## 说明",
  "",
  "明细按脚本中 `systemName → links → linkName/linkUrl` 的配置顺序整理。相同 URL 在不同系统或配置项中重复出现时保留原记录，并以序号和系统组区分。页面是否需要登录、是否仍在运营，以打开后的官方页面为准。",
  "",
].join("\n");
await writeFile(path.join(docsDir, "北京电信业务路径汇总.md"), markdown);
console.log(JSON.stringify({ dataPath, docsPath: path.join(docsDir, "北京电信业务路径汇总.md"), systems: systems.length, routes: records.length, uniqueUrls: urlCounts.size, sourceSha256 }, null, 2));
