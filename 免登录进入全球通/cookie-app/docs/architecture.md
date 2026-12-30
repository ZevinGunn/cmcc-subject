# Cookie App 架构与维护地图

## 入口、所有权和依赖

```mermaid
flowchart TD
  Root["src/main → App"] --> Web["V2App / 路由与按需页面"]
  Root --> Legacy["专属链接、公用页和既有业务页"]
  Web --> UI["页面模型、panelDates、campaign、usePanelRead"]
  UI --> Shared["shared 纯规则"]
  Legacy --> Shared
  UI --> API["api/server → app → routes"]
  Legacy --> API
  API --> Services["api/services"]
  Services --> Shared
  Services --> DB["Prisma / 主库及独立凭据库"]
  Services --> Gateway["workspace/gateway"]
  Gateway --> Workspace["integrations/lingxi-workspace/server"]
  Workspace --> WDB["工作台独立 PostgreSQL"]
  API --> Activities["workspaceActivities / integrations/lingxi-activities"]
  API --> Modules["moduleRouter / deploy/modules"]
  Services --> Bridge["notificationBridge → project-manager"]
  Worker["可选 go-worker"] --> API
```

箭头表示调用或依赖。运行时模块图由 `node scripts/check-architecture.mjs --json` 随代码生成，含文件、边、类型和偏离清单。脚本用 TypeScript 的项目配置解析别名、静态导入、重导出、字面量动态导入及 require。统计范围是 src、api、shared 下的生产 JS/TS，不含声明、测试、工具脚本和 vendor。模板拼接的模块名、Python、Go、HTTP、iframe 和跨仓库桥接需要另外核查。

| 修改位置 | 权威来源与公开边界 | 需要保持的约束 |
| --- | --- | --- |
| 导航、布局、设计 | `src/App.tsx` 分配入口。V2 路由组合归 `V2App.tsx`，延迟加载登记在 `lib/panelPages.ts`，活动路径在 `lib/activityNavigation.ts`。面板样式在 `panel.css` 和 `hub.css` | 各业务页不反向加载页面注册表。原公开路径、窄屏和键盘确认流程需要保留 |
| 读取、刷新、缓存 | `PanelProvider` 持有刷新版本和实时开关。`usePanelRead` 按读取函数及作用域管理快照、取消、超时和旧结果。`activityAvailability.readCounts` 提供授权总数 | 保留上次成功数据并标注失败。授权、可执行、任务完成是不同状态 |
| 账号及权限 | `adminAuthStore`、`userAuthStore` 与各路由校验访问范围。`accountsStore` 和 `publicLinksStore` 暴露主库数据，`prisma/schema.prisma` 定义持久模型。工作台按所有者保存独立授权 | 只按真实标识关联，禁止按脱敏号或尾号合并。历史 JSON 导入路径见 [数据库说明](../README-db.md) |
| 业务展示 | `src/lib/accountDisplay.ts` 负责包含年月日和秒的中文时间与登录方式标签。`businessFields.ts` 负责查询结果的字段优先级 | 保留 V2 短时间、口令毫秒时间与完整中文时间三种展示契约。业务字段允许 0 和 false |
| 口令计划 | `src/v2/lib/campaign.ts` 提供编辑、预览、历史视图共用的类型与规则。日历基础操作在 `panelDates.ts`。Node 调度见 `api/services/workspace/{scheduler,campaignScheduler}.ts`，工作台持久化和执行见 `server/{campaign,engine,store}.py` | 浏览器仅预览。服务端校验账号、时间和执行资格，结果按任务记录核对。跨零点归属开始日，结束时刻排除 |
| 签到、活动 | `CheckinPage` 维护列表筛选、展开行和当前操作目标。`ActivityRoute` 选择工作台活动视图或共享模块，`ModulePage` 管理嵌入视图 | 两套账号来源各有历史计划。保留确认、取消、返回和已失权时的恢复路径，切换不能自动提交 |
| API 和错误 | `api/app.ts` 挂载中间件与路由。`api/routes/routeError.ts` 的 fail 输出标准错误。路由决定 HTTP 状态、业务码及是否允许附加明细 | 结果不明先核对状态。只有明确未发出且业务允许才重试。业务结果不能从 HTTP 状态直接推断 |
| 任务、通知、审计 | 普通任务由 `batchTasks` 与任务调度管理。可选 [Go worker](../go-worker/README.md) 经 Node 接口工作。日志走 `logStore`，统一通知走 `notificationBridge` | 请求标识关联诊断，日志脱敏。推送受理和实际送达分开记录。跨仓库桥依赖相对路径 |
| 配置和交付 | `api/services/runtimeConfig.ts` 加载及校验 Node 环境，工作台有[独立运行配置](../integrations/lingxi-workspace/README.md)。`scripts/release.mjs` 执行发布检查 | 导入 `api/app.ts` 会启动调度。单测直接导入纯模块并模拟外部边界。运行数据和凭据不得提交 |

## 决策与进度

基线 `bebcb32` 有 290 个生产模块、927 条内部依赖、4 组运行时循环。首轮后为 293 个模块、940 条依赖，包含 142 个浏览器模块、141 个服务端模块和 10 个共享模块。统计含 86 条显式类型依赖和 61 条动态依赖。依赖数量包含多个调用方指向同一个实现的边。

1. **切断两组页面循环**。签到嵌入视图由现有路由注入，避免维护第二份页面加载登记。口令历史和编辑器都引用纯模型，移除历史页回引编辑器的边。删除无调用方的 ActivityAccess、专属 CSS 和前端明细请求分支，保留服务器公开端点。验证覆盖 1440、390、320 像素签到操作与额外 1024 像素口令页面。
2. **路由错误归一**。十个本地函数收敛为同一个 HTTP 写出函数。逐项比对 137 处调用的实参含义，公告原先的错误码与请求标识顺序相反。明细为 null、false 或 0 时仍保留。不同业务的异常分类与权限判定保留在各自路由。
3. **架构约束**。`npm run check` 串联类型、模拟项目检查与实际扫描。浏览器、服务器及共享层的方向、服务层反向调用路由、普通 V2 lib 导入页面、运行时环、重新声明路由 fail 都受检查。第六轮已消除存量例外，所有检测到的运行时环均会阻断检查。
4. **展示字段归一**。业务查询三套相同递归搜索合并并复用浅层查找。主页面与专属链接页共用展示类型和格式化。测试覆盖字段顺序、环状输入、异常时间、跨年和原有标签。展示类型与登录对话框提交参数有不同取值，继续分开。

### 本轮验证

- `npm run check`、`npm run test:ui`、`npm run build` 已在隔离目录通过。额外执行路由错误、面板日期、日程、账号活动和请求测试共 16 项。
- 生产构建用本机预览服务验证，`panel-checkin-browser`、`workspace-campaign-browser`、`legacy-business-browser`、`public-account-menu-browser` 四组 Chrome 回归通过，接口均为模拟数据。真实服务发布及外部业务效果不在这些测试的覆盖范围。
- 已完成的批次可按 `e0dc110`、`a7f202f`、`7e97888`、`f38639e` 的顺序独立复查，未更改存储 schema、调度策略或上游协议。

## 待办与边界

| 优先级 | 项目 | 收敛条件 |
| --- | --- | --- |
| 中 | 加入类型后还可见账号存储与会话、日志存储、网龄业务、权益业务四组反馈依赖 | 把需要双向引用的结构放回所属领域，按调用实际需要逐组消除类型反向依赖 |

日常使用 `npm run check`、`npm run test:ui` 和 `node --import tsx --test api/tests/routeError.test.ts`。完整交付还需生产构建与仓库发布链检查。浏览器回归需要本地隔离服务，使用 `WORKSPACE_TEST_BASE` 指向本机后运行 `src/tests/panel-checkin-browser.mjs` 和 `src/tests/workspace-campaign-browser.mjs`。仅使用合成数据及模拟接口。


## 第二轮错误类型归属

设备适配器只需要错误类型。将 StarbucksError 作为独立服务端类型，由协议模块继续导出，其他实现直接引用。避免设备模块反向加载协议实现，保留 instanceof 身份和构造参数。移除两个静态环例外。未改动外部协议。

## 第三轮拼图类型边界

共享层持有界面可读的拼图、任务输入及结果契约。服务端扩展内部原始响应、卡号、检查点及进程状态。客户端直接消费公开投影并移除两处强制转换，路由和页面不再互相引用类型。现有脱敏契约仍由模拟用例验证，移除两条跨层例外。最终扫描 294 个生产模块，只有一组含按需加载的运行时环。未恢复下线页面入口。

## 第四轮任务列表响应

周三任务列表与其他请求共用 `wedRecharge.ts` 内的 `postJson`。原两个私有函数除名称外逐字相同，解码均由 `decodeMaybeBase64Json` 处理。迁移唯一调用方，删除副本。在迁移前后使用模拟 HTTPS 响应覆盖 JSON、Base64、401、503、业务登录失效及业务拒绝，专项测试已接入 `test:release`。不变更请求、超时和重试策略。

## 第五轮账号激活规则

`shared/accountActivation.ts` 管理账号激活原文、页面摘要、有效性三态。账号路由与批任务使用原文判定，Home 与 PublicLogin 使用同一份展示投影。任一成功码优先，无结果码时返回未知。原始响应中非字符串的 data.resultCode 可能影响服务端状态，展示层仍忽略该字段。保留数组不能写入缓存、旧页面仍能显示空摘要的差异。没有改变实际过期时刻、重试条件与凭据策略。

从迁移前的四个实际调用文件提取纯函数，使用 1,007 组模拟输入对比，前后结果一致。已接入账号激活契约测试与防止原函数重新出现在调用方的 AST 检查。

## 第六轮清除运行时依赖环

`qqtSso → yunpanSso → qqtLoginStatus → cmccHttp`。全球通与云盘共享登录状态请求。云盘不再动态回引全球通换票模块。保留 qqtSso 的 isQqtTokenAuthenticated 公开导出、原请求参数、检查时机和异常映射。旧会话要求字符串成功码，换票后的完整会话继续兼容数字成功码。没有新增重试或更改判定条件。

独立进程分别先加载两个适配器，使用模拟请求验证超时参数、网络错误、未知状态、HTTP 拒绝、会话变更和状态码类型差异。重构前后 `npm run test:yunpan` 通过。删除最后两个循环依赖例外及例外机制。扫描 296 个模块、950 条依赖，运行时环为零。

## 第七轮入口权限

管理员请求、本机识别和入口 Cookie 解析归 `api/services/serviceLoginGuard.ts`。任务与 worker 路由删除本地副本，应用入口复用后两项。门户来源、请求头优先级与页面名单由入口保留。业务 Cookie 工具使用 Map，语义独立。未改动凭据存储和权限策略。

对照迁移前实现验证 960 组合成请求。任务和 worker 的 5 个端点均在读取业务数据或转发前拒绝错误密钥，返回 403 及请求标识。入口不得重复定义请求守卫，架构检查和发布前测试已覆盖。

## 第八轮跨端响应类型

`shared/apiResponse.ts` 收拢 20 处声明。BasicApiResponse 用于通用查询，ApiResponse 增加账号诊断字段，TracedApiResponse 强制请求标识及错误码，DetailedApiResponse 允许失败明细。现有 cmccTypes 和 V2 types 的类型导出不变。工作台、worker 等业务特定响应保留独立模型。

用 TypeScript 逐一核对四组联合类型的字段名、类型和可选性。20 个文件移除注释后的 JS 转译结果在本批次前后一致。类型测试约束必填字段及明细边界，架构检查禁止重新声明通用联合类型。

## 第九轮账号响应与输入

`src/lib/accountResponse.ts` 统一 Home、PublicLogin 和 AccountLoginDialog 的旧版响应读取。弹窗采用简短报错，原账号页保留页面内容提示及异常文本截断规则。控制台仅记录来源和 HTTP 状态，不记录响应正文与诊断对象。V2 使用异常和网关映射，继续独立处理。账号与验证码的纯数字输入归 `accountDisplay.onlyDigits`。PhoneInput 的输入法、全角数字与区号处理仍由组件管理。

三处解析及数字提取通过 36 组迁移前后差分。使用隔离静态预览和合成账号，验证 1440×1000、390×844、390×568 三个视口的账号菜单、输入、焦点、键盘及失败恢复。浏览器脚本在整个上下文拦截请求，覆盖新标签页。检查完成后无运行服务保留。

本轮累计验证通过 `npm run check`（5 项架构测试，扫描 298 个模块与 978 条依赖，零运行时环）、`npm run test:release`（模拟发布验证与 33 项测试）、`npm run test:yunpan`、`npm run test:ui`、`npm run build` 以及新增模块与测试的定向 ESLint。未连接真实业务账号或部署。后续如要改变原账号页异常文本展示范围，需单独确认产品提示要求。

## 全仓第三轮治理 2026-12-27

- `api/routes/accountAccess.ts` 负责 9 个业务路由的身份判断、账号范围和脱敏。订单和活动优先管理员，查询及退订保留原有顺序。拒绝路径不访问上游。新增入口应覆盖身份冲突和无权访问场景。
- 账号与专属链接继续使用原数据库。仅历史导入脚本读取 `api/scripts/legacyJson.ts`。独立的 `publicLinkPushStore.ts` 保留 v1 文件格式，单进程排队写入，在同目录替换成功后才发布缓存。多进程写同一文件需另行设计。
- `api/services/aigouResponse.ts` 统一对象解析、结果码及提示。会话可返回空值，购物车和订单保留原异常，套餐服务自行决定是否尝试 Base64 解码。
- 弹层关闭、预开跳转窗口与周三配置由 `useDialogDismiss`、`usePendingSso`、`useWedAppTokenConfig` 处理。公告、复制回退和星动日缓存分别归属 `src/lib` 下的 announcementRequest、clipboard 和 xdrPrize。页面保留原反馈和后续操作。
- 内嵌工作台的 `server/task_fields.py` 持有活动和健康检查共用的时间、脱敏与结果字段逻辑。修改共享模块时一并核对 `scripts/release.mjs` 中的活动进程依赖和发布测试。独立宿主及同名的其他服务按其真实导入关系处理。
- 合并前执行 `npm run check`、`npm run test:release`、`npm test`，交互变更另做合成账号的桌面和窄屏验证。此次未迁移数据库、改动上游协议或调整实际业务计划。
