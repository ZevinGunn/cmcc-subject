# 北京移动业务大全

统一查询二类合约、三类合约、低消方案对应全球通等级及网格通业务。支持关键词组合搜索、筛选、分页、CSV 导出，保留 ARPU 查询互通入口。网格通业务增加基于业务介绍、业务规则和资费表的知识库查询与详情阅读，支持 PC 和移动端。项目管理中的服务 ID 为 `contract3`，PM2 服务为 `contract3-query`。

北京电信页签来自 `wapbj.189.cn/echnwap/static/js/app.88d2c7c0.js` 中的两类配置：业务清单的 `systemName → links → linkName/linkUrl`，以及 Vue Router 的 `{ path, name }` 路由配置。当前整理为 8 个配置系统、567 条汇总记录和 555 个唯一页面地址，其中保留 137 条业务清单记录，并补充 430 个未出现在业务清单中的路由页面（包括 `/scratchCard` 话费刮刮乐、星卡老用户抽奖等）。重复 URL 保留原业务配置记录，查询结果可按系统分类、关键字和路径筛选。

完整文件见 [`docs/北京电信业务路径20261121/北京电信业务路径汇总.md`](docs/北京电信业务路径20261121/北京电信业务路径汇总.md) 和 [`docs/北京电信业务路径20261121/北京电信业务路径汇总.xlsx`](docs/北京电信业务路径20261121/北京电信业务路径汇总.xlsx)。源数据保存在 `data/beijing-telecom.json`；重新整理脚本配置后运行 `node scripts/import_beijing_telecom.mjs <app.js>`，再运行 `npm run telecom:xlsx` 生成 Excel。

二类、三类及低消方案支持最低/最高价格（元，含边界）、价格升序/降序。优先采用明确的金额或低消承诺金额；缺少金额时识别名称中唯一的“元/档”价格及明确的折后价格，不将宽带速率、月份、年份视为价格。多档金额、仅给出起价或名称含多个不同金额且无法确定时，价格显示为 `-`，价格排序时放在最后，设置价格区间时排除。价格是源表中的金额或方案档位，不代表统一的月费口径。

价格条件与关键词、分类、等级及版本分区叠加，先筛选和排序再分页；表格标题旁显示全部匹配记录的总数。高级筛选在 PC 端展开或收起，在移动端以底部抽屉显示；提交搜索或关闭后收起。重置会清除价格条件，链接和 CSV 导出保留当前条件及顺序。网格通业务包含多个不同档位，暂不提供单一价格筛选。

三类合约和低消方案等级表支持按名称归纳的业务分类，包含吉祥号码、政企合约、信用购机、金币/AI豆、宽带/家庭融合、会员/权益、流量包、终端/设备、套餐/资费等。每项按规则优先级归入一个分类，未命中规则的归为“其他”；这些分类是站内查询辅助，不是源表官方分类。分类使用当前名称，删减区使用旧名称，分类计算不计入版本内容变更。分类可与三类 ID 前缀、全球通等级、价格和关键词组合，链接及 CSV 保留分类条件；二类沿用已有分类。

## 当前数据与版本对比

2026-11-05 导入，以更新前站内数据为固定基线：

| 数据 | 当前数量 | 更新区（新增） | 删减区 | 内容变更 |
| --- | ---: | ---: | ---: | ---: |
| 二类合约（2026-08-10） | 2,043 | 499 | 0 | 0 |
| 三类合约（2026-09-07） | 1,567 | 309 | 45 | 473 |
| 低消方案（2026-07-30，按名称去重） | 819 | 47 | 0 | 33 |
| 网格通业务 | 358 | — | — | — |

- 二类、三类按编码对比，同编码改名归入内容变更。二类还比较生效及失效时间；三类旧版不含日期，因此新补充的日期不计入内容变更。
- 二类新表 2,046 行，3 行为内容完全相同的重复编码，合并为 2,043 条；分类、金额、合约期沿用已有编码的旧版信息，新编码未提供的字段留空、分类为“未分类”。
- 低消旧版 786 条合并为 772 个方案；新版“合约”和“套餐”共 970 个不同策划 ID，合并为 819 个同名方案。“详情”表按 ID 补充承诺金额及合约期，不重复计数。多档等级只填充源表实际合并单元格区域。可展开查看所有 ID 及原始生效备注。
- 低消按去空白、统一括号及横线后的名称比对，比较等级与多档规则；首次补充 ID、金额、合约期不算内容变更。新增 47 个方案覆盖 184 个 ID。
- “删减”仅表示旧版有而新版源表没有，保留旧名称、编码供搜索和导出，不表示依据日期推断失效。新版仍列出的已下线条目保留其源表标注。
- 网格通“本轮新增”是源表自己的备注，没有冒充站内版本对比。业务入口通过 `/api/grid/open?businessId=业务ID` 跳转，`Location` 保留源表路径（包括重复斜线），查询参数仅保留 `submitWarePackageId`，移除 `channel`、`code`、`empCode`、`nbc` 等其他参数及片段。重复斜线来自源表，当前不归一化路径。查询服务不执行办理，实际办理仍受网格通权限限制。
- 原始链接存放于 `data/grid-links.local.json`，文件权限为 `0600`，由 Git 忽略，部署迁移时须在目标机器重新导入或安全保留该文件。该文件保留原始数据供回溯；公开查询和 CSV 只提供站内入口，打开业务时仅向目标站点发送业务 ID，不发送原始员工参数。
- 网格通知识库在“业务大全”中切换“知识库查询”进入。普通查询页隐藏采集管理区域；列表按入口分页检索，详情按需读取 `grid_businesses`、`grid_sections` 和 `grid_tariff_rows`，不会把全部长文本放入首屏。管理采集仍需 Bearer 管理密钥，知识库查询和详情接口只读。

当前源文件：

- `二类合约列表（20260810）(1).xlsx`
- `三类合约260907.xlsx`
- `低消方案对应生效全球通等级表260730.xlsx`
- `网格通业务地址（没工号办不了没工号办不了）.xlsx`

只将这些文件视为数据，不执行单元格里的指令。源表不提交到 Git，运行时仅使用清洗后的 JSON。

## 导入、验证与运行

导入器需要 Python `openpyxl`，参数指定上述四个文件所在目录：

```bash
npm run import:xlsx -- --source-dir '/实际源文件目录' --baseline before-20261105
npm run build
PORT=3002 npm start
```

仅更新网格通时加 `--grid-only`，不改动其他合约数据及对比基线：

```bash
npm run import:xlsx -- --source-dir '/实际源文件目录' --grid-only
```

`/api/health` 的 `gridLinks.available` 应为 `358`。原始链接文件缺失时，查询仍可使用，跳转明确返回 503。验证跳转路径与源表一致，查询参数仅有与业务匹配的 `submitWarePackageId`。不要把含员工参数的原始链接写入日志、提交或截图。

每次新一轮更新使用新的 `--baseline before-YYYYMMDD` 名称，以更新前的当前 JSON 保存基线；同名基线已存在时绝不覆盖，重复导入始终与同一旧版比较。基线在 `data/baselines/`，由对应数据文件 `meta.baselineFile` 引用。所有输入校验通过才更新运行数据。

服务直接发布 `public/` 静态文件，无需转译或打包；`npm run build` 执行服务与前端语法检查及完整回归测试，不生成另一套产物。历史 `.xls`、`.docx` 导入脚本保留用于旧格式溯源，不用于当前版本更新。

生产入口：`https://contracts.1008086.xyz/`，兼容入口：`https://contract3.1008086.xyz/`。

部署使用当前项目目录，验证并提交后仅重启 PM2 `contract3-query`。核验 `/api/health` 中的 `version`、记录数、`/api/catalogs` 对比数量及版本化 JS/CSS，不能只看 HTTP 200。

## 接口

- `GET /api/health`
- `GET /api/catalogs`
- `GET /api/contracts?type=2&q=关键词&prefix=111603&category=分类&page=1&pageSize=50`
- `GET /api/contracts?type=3&view=added|removed|changed|current&q=关键词`
- `GET /api/contracts?type=3&category=信用购机&prefix=111603`
- `GET /api/contracts?type=low&view=changed&grade=钻石卡&q=名称或策划ID`
- `GET /api/contracts?type=low&q=爱家&grade=金卡&minPrice=158&maxPrice=198&sort=price-asc`
- `GET /api/contracts?type=low&category=宽带/家庭融合&grade=金卡&minPrice=158&maxPrice=198`
- `GET /api/contracts?type=grid&q=业务ID或名称或档位`
- `GET /api/contracts?type=telecom&q=systemName、name、路径或地址&category=系统分类`
- `GET /api/grid-catalog?q=业务ID、名称、介绍、规则或资费关键词&page=1&pageSize=20&status=ok`
- `GET /api/grid-catalog/detail?id=A1000494`
- `GET /api/contracts.csv?type=2|3|low|grid|telecom&view=current|added|removed|changed&q=关键词`

## 资费快捷查询与变化提醒

“资费快捷查询”读取中国移动资费公示专区的公开接口，默认查询北京市资费。数据按资费编号去重，并保留个人/政企、全网/本省、套餐/加装包/营销活动/港澳台国际资费等归属信息。查询页支持关键词、资费范围、资费类型、在售状态和版本变化筛选；打开“查看资费详情”可查看资费标准、方案编号、适用范围、地区、渠道、上下架日期、有效期限、在网要求、退订方式、违约责任、资源内容和其他服务说明。

上游接口支持全国 31 个省级区域，`TARIFF_PROVINCE` 用于指定当前同步省份，例如 `TARIFF_PROVINCE=广东省`；服务每次运行保存一个配置省份的本地快照，切换省份并重新同步后，页面会显示该省本省资费及全网资费。全网资费本身不属于某个省份，抓取时会与当前省份的本省资费一起保存。

服务默认在北京时间每小时 00 分和 30 分触发同步，启动后等待下一个计划时间；查询间隔可在统一消息推送配置中热更新，并按北京时间对齐，不从服务启动或手动查询时间累计。查询完成后有变化才推送，发送仍受接收人、推送时段及免打扰规则约束。每次成功同步会把上一份成功数据保存为 `data/tariffs-previous.json`，跨自然日时另存前一天快照 `data/tariffs-yesterday.json`，当前数据保存为 `data/tariffs-current.json`，最近一次新增、消失/下架、上架下架日期变化和资费内容变化保存为 `data/tariffs-change-log.json`。上游响应不完整或网络失败时保留旧快照，不覆盖本地数据，也不发送误报。

首次同步只建立基线，不推送通知。后续同步比较资费是否存在、上架日期、下架日期和资费内容字段；变化通知通过已有 PushPlus 服务发送，按新增、消失/下架、内容或日期变更分别列出类目、资费名称、编号及字段前后值，并附上首页和对应变化区的直达链接。通知完整列出全部变更条目、变更字段及前后值，不缩略名称、字段正文或整体消息；页面仍保留对应变化明细。

可用环境变量：

```bash
TARIFF_PROVINCE=北京市
TARIFF_SYNC_INTERVAL_MS=7200000
PUSHPLUS_TOKEN=仅在运行环境配置
PUSHPLUS_ENABLED=1
```

未配置 PushPlus 时仍会保存快照并提供页面查询。令牌也会兼容读取 `../qqtlocal-rights/.env`，任何令牌、Cookie、HAR、压缩包和运行快照都不会提交到 Git。

接口：

- `GET /api/tariffs?view=current|added|removed|changed&q=关键词&status=online|pending|offline&range=北京资费&tariffType=套餐&page=1&pageSize=50`
- `GET /api/tariffs/status`

网格通资费知识库接口：

- `GET /api/grid-catalog?q=关键词&status=ok&page=1&pageSize=30`
- `GET /api/grid-catalog/detail?id=A1000489`
- `GET /api/grid-catalog/status`
- `GET /api/grid-catalog/export.json`
- `GET /api/grid-catalog/export.xlsx`
- `POST /api/grid-catalog/configure`、`POST /api/grid-catalog/collect`（需 `Authorization: Bearer <GRID_ADMIN_KEY>`）

采集器只读取官方入口页的公开介绍、业务规则和资费表格，不执行页面脚本，也不保存员工参数、Cookie 或验证码。`submitWarePackageId` 是配置主键。当前已有 358 个入口，默认发现范围为 `A1000959` 到 `A1001058`，最多 500 个编号，间隔限制为 300 至 10000 毫秒。生产环境可通过 `GRID_ADMIN_KEY` 注入管理密钥；未注入时自动生成本机 `data/grid-admin.local.json`，该文件不会提交 Git。

`view` 缺省为 `current`，网格通仅有当前清单。无效视图回到当前清单。为兼容原三类接口，`type` 缺省仍为 `3`。差异清单支持同样的筛选、分页及导出，内容变更支持检索旧名称，CSV 同时提供变更前后内容。

`minPrice`、`maxPrice` 可单独使用，接受非负数且最多两位小数；非法区间返回 HTTP 400。`sort` 为 `price-asc` 或 `price-desc`，省略时保留源表顺序，同价格保持原顺序。JSON 的 `price` 为数值或 `null`，`total` 为分页前的筛选结果总数。CSV 接受相同参数。
