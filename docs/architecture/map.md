# 架构与状态所有权

GitHub 源码快照将本地子仓展开到根仓，原始仓库的版本记录见[快照说明](../../patches/README.md)。

按最具体的目录划分维护边界。下表的前两列同时供依赖检查读取。根仓项目共享版本历史。子仓单独提交，父仓以 Git 指针锁定版本。独立仓自行管理版本。服务 ID、域名、运行端口、基础设施、公开状态由 [部署清单](../../project-manager/services.json) 提供，运行依赖图由工具从该清单生成。临时数据和网页存档没有写入生产的权限。

| 目录 | 归属 | 公开边界和技术选型 | 状态所有者与变更约束 |
| --- | --- | --- | --- |
| project-manager | 根仓 | Node 管理 API、V1/V2 静态界面和通知桥 | services.json 定义服务，server.js 管授权，notifications/store.mjs 管队列，hub.mjs 管调度和重试 |
| service-clients | 根仓 | Electron、Android WebView 与独立小程序 | shared/services.json 管入口，站点管认证，壳只维护导航和来源隔离 |
| bj-cmcc-qy | 根仓 | Vue → Node 权益 API | backend 服务维护会话和 offerOrderLogService 记录，页面不判定业务成功 |
| bj-mobile-business-local | 根仓 | Vue → Node 业务查询 API | 普通会话与 quickOrders 的商城会话各归本域，禁止按同名文件合并 |
| bjcmcc-route-hub | 根仓 | Vue → 目录管理 API | catalogStore 维护目录，adminSession 维护管理员授权，importService 协调导入 |
| coc-rights-order-local | 根仓 | Vue → 本机 Node API | 后端负责布局解读和会话，原始个人抓包不得入测试仓 |
| contract3-query | 根仓 | Node 查询 API，Python 数据导入 | tariff-store 管查询快照，tariff-sync 负责更新，前端只读 |
| ct189-local | 根仓 | Vue → Node 服务，独立青龙 Python 客户端 | accountStore 管账号，scheduler 排程，执行器负责外部交互，青龙脚本单独分发 |
| shanxi-order-local | 根仓 | Web → Node 公网及本机适配器 | domain 定义业务，account-store 存账号，ledger 管流水，public-session 隔离访问方 |
| tools-workbench | 根仓 | React 工具页 | 页面维护瞬时状态，utils 提供纯计算，构建不持有业务会话 |
| wed-puzzle-toolbox | 根仓 | React → Express 子路径 API | 独立按用户保存进度，授权由主面板提供，旧入口的下线范围待确认 |
| 云盘/yunpan-login-local | 根仓 | 独立 Node 登录工作台 | 本机服务持有会话，公开状态受部署清单约束，独立于 caiyun |
| wangka-order-local | 根仓 | Python HTTP → UpstreamClient | HarStore 只读样本，模拟与真实模式显式隔离，测试只用临时目录 |
| migu-quick-order | 根仓 | Python 服务与静态页面 | config/products.json 管商品，服务端决定业务结果 |
| starbucks-price-monitor | 根仓 | Python 监控和查询服务 | monitor 管采集与告警，service 提供访问，推送订阅只在本机 |
| cloudapp-flow-simulator | 根仓 | Node 本地流程模拟 | 模拟状态限本项目，测试不得调用外部服务 |
| ai豆倍享合约-本地在售模拟 | 根仓 | server.mjs 静态模拟 | 保存的站点资源只作输入，不修改原始资源 |
| local-services | 根仓 | PM2 本机启动脚本 | ecosystem.config.cjs 管本地进程，独立于公开服务注册 |
| _部署方案 | 根仓 | 边缘配置、安装与运维脚本 | 只维护转发和运行环境，项目业务规则归源服务，历史脚本执行前核对现行清单 |
| codex-policy | 根仓 | 开发约束 | 项目规则检查，非应用配置 |
| docs | 根仓 | 文档和离线生成器 | 维护运维说明、决策与验证记录，不复制凭据 |
| architecture | 根仓 | Node 静态分析、Python AST 与契约检查 | 复用本表、服务清单和各仓 Git 索引，报告只写本机 |
| 免登录进入全球通 | 根仓 | 旧脚本与主面板版本指针 | 仅管理历史工具及子仓版本，现行应用由子仓发布 |
| 免登录进入全球通/cookie-app | 根仓 | React → TS 路由 → 业务服务，Python 适配器与 Go worker | 业务授权归 accountAccess，账号和链接使用数据库，推送设置独立落盘。内嵌工作台任务字段归 task_fields，见[面板地图](../../免登录进入全球通/cookie-app/docs/architecture.md) |
| cmcc_workspace | 独立仓 | Python 工作台、插件、Web 与桌面壳 | workspace 负责共享服务，活动包独立拥有调度与页面状态。Web 依赖归 web，嵌入版需单独同步 |
| caiyun | 独立仓 | Web → Go API、后台 worker | internal 和 migrations 管业务持久化，Compose 编排与根仓服务分开 |
| cmcc-notice | 根仓 | 静态多页 → Express 公告 API | 页面用同一请求适配器，服务负责上游数据 |
| qqt/qqt-cmicrwx | 根仓 | 全球通专区的独立历史实现 | 单独启动并维护页面资源，不与 qqt 共用编译目录 |
| qqt | 根仓 | Vue → Node API | 浏览器本地列表跨页面共享，登录与休息室会话有不同生命周期 |
| qqtlocal-rights | 根仓 | 本机权益服务已登记的通知桥 | 通知桥只递交事件，队列归管理后台，未纳管的运行目录不可作为源码发布 |
| 好礼多多本地版查询 | 根仓 | 两个 Node 启动入口 → proxy.js | 共用请求处理及静态页，端口由入口选择，运行日志不入库 |
| 参考工具/rea | 参考仓 | 上游参考实现 | 只登记仓库，不更改其实现或调用外部服务 |
| 参考工具/cmcc-auto-checkin | 参考仓 | 上游参考实现 | 只登记仓库，启动关系见 local-services |

## 数据流与开发入口

1. 浏览器和客户端通过站点 API 访问业务。跨域认证、权限验证和结果判定均由服务端处理。站点之间没有共享前端状态库。
2. 各站点自行维护会话、任务、缓存和执行记录。跨服务通知经通知桥传给管理后台，后台保存队列、处理静默期并投递。站点不应重复实现队列重试。
3. 部署清单的 dependencies 表示运行设施。源文件 import 图表示代码依赖。反向代理、定时任务、HTTP 请求和跨进程读写须另核运维文档，不能从 import 推断。
4. 以表中目录分配并行工作。先在所属仓建立独立工作树，涉及公共 API 时先写契约，提供方提交后迁移消费端。先更新最深层子仓，再更新父仓指针。验证和上线分别记录。

## 资料边界

根目录其余网页导出、接口样本、历史报告、outputs 和云盘目录中登录工作台以外的文件作为资料保存。每次扫描列出未分类顶层目录和未解析边，便于复查。vendor、构建输出、测试和第三方项目不计入生产依赖环。独立仓未检出时明确标记缺席，不能据此判定跨仓检查通过。
