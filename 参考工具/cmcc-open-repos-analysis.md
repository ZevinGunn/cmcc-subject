# CMCC 与自动任务开放仓库本地分析

更新时间为 2026 年 11 月 21 日。分析对象来自公开 GitHub 仓库，统一保存到 `/Users/ZevinGunn/.local/share/cmcc-activity-reference/externals`。本轮只做源码、文档、提交历史和配置样例的静态分析，没有执行第三方任务，没有导入手机号、验证码、Cookie、Token、HAR 或推送密钥，也没有改动生产代码。

## 本地快照

- 机器可用的 11 个仓库已完整克隆，并保留各自的 Git 历史和来源地址。
- `3238614968/caiyun` 的完整 Git 拉取在本机超时。已保存其 `master` 提交 `bef31160ca18a1787bb236eda5fc111644e9a59f` 的完整文件树，以及 57 份重点文本文件。快照目录是 `/Users/ZevinGunn/.local/share/cmcc-activity-reference/externals/3238614968_caiyun`。
- 机器可读清单保存在 [cmcc-open-repos-manifest.json](./cmcc-open-repos-manifest.json)。它记录每个仓库的本地路径、提交、许可证观察、分析范围和建议用途。

| 类别 | 仓库 | 本地状态 | 主要价值 |
| --- | --- | --- | --- |
| 中国移动 / 灵犀 | `mli84/cmcc-auto-checkin` | 完整克隆 | 当前最完整的活动脚本、autoLogin 现签、JWT 缓存、通知和多账号入口 |
| 中国移动 / 灵犀 | `Rex-Du/cmcc-auto-web` | 完整克隆 | `mli84` 的旧分支差异，适合定位功能演进 |
| 中国移动 / 历史协议 | `1009394958/10086-checkin` | 完整克隆 | Quantumult X 的 Cookie、x-token、加密体捕获与旧版接口 |
| 中国移动 / 文档 | `ChinaTelecomOperators/ChinaMobile` | 完整克隆 | 当前提交只有 README 和 LICENSE，暂无可复用执行代码 |
| 中国移动 / 设备端 | `Eitan-S-23/china-mobile-10086-checkin-autojs` | 完整克隆 | 无障碍、文本控件、OCR 和视觉兜底 |
| 咪咕 | `QikaiXu/migu-sign` | 完整克隆 | GitHub Actions 单 mToken 任务样例 |
| 咪咕 | `charyzhai/migu-sign` | 完整克隆 | 与 qikai 版本比较接口路径和签到流程 |
| 咪咕 | `njc-myself/migu-sign` | 完整克隆 | 与 qikai 版本比较接口路径和签到流程 |
| 多账号任务平台 | `3238614968/caiyun` | API 重点快照 | Worker、Redis、租约、幂等、死信、账号隔离和独立咪咕 Provider |
| 运营商查询 | `weieast1314/carrier-usage-skill` | 完整克隆 | Provider 协议、账号注册表、会话权限、脱敏和只读查询边界 |
| 通用签到 | `KD-happy/KDCheckin` | 完整克隆 | 青龙配置、多账号和多通道推送的历史框架 |
| 通用签到 | `sxx1314/dailycheckin` | 完整克隆 | 旧版 Python 任务选择和通知抽象 |

## 重点分析结论

### `mli84/cmcc-auto-checkin`

这是本地参考库中最接近当前灵犀工作台的中国移动活动脚本。它把活动脚本和会话签发拆成独立模块，覆盖每日签到、累计奖励、AI 豆任务、周三充值日、评价有礼、AI 豆兑换、限时秒杀、流量查询和部分省级活动。

`cmcc_session.py` 的实现重点是每次运行时用 `uamonekeylogin/autoLogin` 现签新的 App 会话，再调用活动侧 `appTokenLogin`。代码把请求体和响应体的 AES-CBC、请求头摘要、Cookie 中的 `JSESSIONID` 参与计算、HAR 模板导入和失败码都集中处理。进程内还有 600 秒的已签会话复用，目的是减少同一账号短时间重复换票触发限流。这个设计与当前项目的 `mobile_capture.py` 和 `app_login.py` 适合做字段级对照，但仓库没有发现 LICENSE 文件，不能直接复制代码进入产品。

代码把 `410000`、`210000`、`233031` 和 `420000` 之类的结果码映射成失效、频控和设备冲突提示。这里的结论只能作为第三方仓库的实现观察，不能把它当成官方协议保证。尤其是“无须常驻保活”和“当前手机指纹必须匹配”的判断，需要用本地已授权账号和新的抓包证据重新验证。

任务脚本使用 dry-run、按账号尾号隔离缓存、Server 酱或 Bark 推送，并把秒杀、普通签到和余额查询分开。工作流通过并发组让同一账号任务串行，这一点可以直接作为现有任务调度器的审计对照。

### `Rex-Du/cmcc-auto-web`

这是 `mli84` 的较旧分支。与当前版本相比，它缺少 `cmcc_session.py`、`cmcc_seed.py`、`cmcc_gold.py`、流量 Widget 和部分工作流增强，适合作为历史差异源，不适合作为新的协议基线。它的提交历史集中在推送、周三活动和签到任务调整，可以帮助定位旧接口与新接口的迁移范围。

### `1009394958/10086-checkin`

这是 Quantumult X 方案。`10086_capture.js` 通过本地重写捕获 Cookie、`x-token` 和加密请求体，覆盖 `autoLogin`、用户信息、积分、话费、套餐和 QWHD 转盘入口。签到脚本会读取 Quantumult X 的持久化存储，并使用响应头里的 `r-token` 更新后续请求的 `x-token`。

它的价值在于提供了旧版客户端的请求头和脚本运行边界。它没有统一的服务端账号模型，也没有可靠的多账号任务日志和长期会话轮换。仓库没有发现 LICENSE 文件，且脚本依赖 Quantumult X 运行时，不能直接迁移到服务端。

### `Eitan-S-23/china-mobile-10086-checkin-autojs`

这是 AutoJs6 设备端脚本。代码使用无障碍节点、文本控件、坐标点击和 OCR 多级定位签到入口，并在页面状态变化后验证“已签到”或累计次数。它不依赖固定 API 签名，适合接口变更、加密体无法复现或必须真实打开 App 的场景。

它的缺点是必须有真实 Android 设备和前台 UI，受分辨率、权限、登录状态、弹窗和 App 版本影响。当前项目只应把它作为人工授权的设备端兜底方案，不能当作服务端常驻任务实现。

### `ChinaTelecomOperators/ChinaMobile`

当前提交只包含 README 和 GPL-3.0 LICENSE，没有脚本、接口实现或可运行配置。它可以保留为历史链接和许可证观察项，不能作为功能实现来源。

### 咪咕三个 Fork

三个仓库的 GitHub Actions 工作流和主脚本高度相似。共同模式是每小时触发一次工作流，从仓库 Secret 读取完整 `COOKIE`，再把 `mToken` 作为 Cookie 发送到咪咕爱看签到接口。它们没有响应结构化、失败重试、账号维度日志、Token 轮换或 pushplus 结果汇总。

`qikai_xu/migu-sign` 使用 `migu-activity-custom/sign/sendAward`，`charyzhai/migu-sign` 和 `njc-myself/migu-sign` 使用 `migu-sign/sign` 与 `migu-sign/checkSign`。三者 README 都包含示例 mToken 形态，后续引用时应先做脱敏和凭据扫描。三者都没有发现 LICENSE 文件，且代码年代较早，适合做接口历史对照，不能推断当前咪咕服务仍接受相同请求。

### `3238614968/caiyun`

这个项目的复用价值集中在任务平台设计，而不是中国移动 App 协议。重点快照中的 `backend/internal/app/worker/migu_jobs.go` 使用北京时间窗口、分布式任务租约、账号分页和按任务日期与账号生成的幂等键。重复调度只会提交同一业务操作键，Worker 重启后可以继续处理未完成任务。

`backend/internal/core/concurrency/task_manager.go` 将账号任务放进有界队列，由固定并发 Worker 执行，结果单独进入结果队列并汇总成功数、失败数、耗时和最后执行时间。`worker_queue.go` 记录重试次数，达到上限后进入死信队列，并在启动时恢复超时处理中任务。

`backend/internal/core/api/migu.go` 把咪咕会话按账号保存为 `MiguSession`，包含账号标识、`pacmtoken`、设备 ID、IP 和创建时间。登录过程先用云盘授权换票，再请求咪咕 token 校验接口，校验返回的用户标识与当前账号一致后才建立会话。`migu_sign.go` 单独实现咪咕请求签名和编码算法。该会话被限制在账号任务存储中，任务日志不保存完整凭据。

`backend/internal/core/auth/app_refresh.go` 先用 AES-GCM 调用移动云盘刷新接口，再用新的授权请求 `querySpecToken` 验证，只有刷新和验证都成功才更新数据库。这个“两阶段提交凭据”的思路可以借鉴到当前工作台的保活逻辑。

该项目快照还包含 HAR 复核、设备 SDK、Redis Streams、操作租约和运行失败文档。涉及真实 HAR 的上游文档只保留了路径和摘要，当前本地快照没有导入用户的 HAR 文件。

### `weieast1314/carrier-usage-skill`

这个项目提供了一个可迁移的 Provider 协议。认证会话只暴露 Provider 标识，实际网页登录会话保存到权限为 0600 的本地文件。配置层强制校验文件权限和最小刷新间隔，输出层默认使用脱敏标识，日志和命令行不接收完整手机号、Cookie、Token 或短信验证码。

`CarrierProvider` 把账户、余量、套餐、已订业务、成员线路和资源查询统一成能力集合。这个结构适合给现有灵犀工作台增加“账号能力”与“任务能力”的分层，也适合把中国移动查询、咪咕查询和云盘查询放在不同 Provider 下，避免混用认证域。

### `KD-happy/KDCheckin`

这是基于青龙的多站点签到集合。`Cookie.yml` 统一保存多账号配置，`KDconfig.py` 统一处理 pushplus、企业微信、钉钉、go-cqhttp 等通知。它支持通过 `signList` 选择任务，也支持账号级别的推送开关。

它的实现年代较早，推送函数缺少统一超时、响应格式校验和结构化日志，Cookie 配置文件里也有多种明文凭据形态。可以借鉴配置分组和推送适配器的接口，不能直接复制凭据存储和网络请求代码。

### `sxx1314/dailycheckin`

这是一个旧版 Python 多平台签到包，提供任务选择、包含或排除列表、配置转换和多种通知变量。当前源码目录包含联通、天翼云盘、网易云音乐等模块，没有发现中国移动或咪咕的现行实现。它适合作为历史任务编排参考，不应作为现行运营商协议来源。

## 当前项目的参考优先级

1. 中国移动 App 和灵犀协议，优先对照 `mli84`，再对照现有 `lingxi-workspace` 的 `app_login.py`、`mobile_capture.py` 和活动模块。
2. 多账号、任务幂等、并发上限、失败重试、死信和统一日志，优先参考 `caiyun` 的 Worker、操作和队列结构。
3. 运营商查询与账号能力抽象，参考 `carrier-usage-skill` 的 Provider、权限和脱敏边界。
4. 咪咕任务单独建立认证域和账号存储，参考 `caiyun` 的 Migu Provider，同时只把三个 migu-sign 仓库当作历史接口样本。
5. UI 不可用或接口无法复现时，才评估 AutoJS6 设备端兜底。
6. Quantumult X、旧版 dailycheckin 和文档型仓库只作为历史资料，不作为生产协议基线。

## 不纳入生产代码的内容

- 第三方仓库里的 Cookie、Token、手机号样例、HAR 路径和抓包截图。
- 未声明许可证的仓库代码，除非后续完成单独的许可证核验和授权决策。
- 只依赖单个 mToken 或完整 Cookie 的咪咕脚本。
- 需要前台真实设备的 AutoJS UI 操作。
- 将移动云盘授权、咪咕会话和中国移动 App 主会话混用的实现。

## 复核顺序

后续如果要把任一能力接入现有工作台，先为每个 Provider 建立接口和凭据生命周期测试，再加入任务调度。任务提交、换票、刷新和奖励领取都要使用账号级幂等键，日志只保留脱敏账号和摘要。提交前需要重新核对上游分支、许可证、接口返回结构和服务端当前限流结果。
