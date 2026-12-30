# 中国移动 App 缓存登录证据附录

核对日期：2026-11-24，北京时间。仅离线读取现有代码、三个 HAR 与已有实测摘要。本次没有发短信、登录、刷新线上票据或执行活动。整体流程与可实施方案见[登录保活与活动换票全流程](./中国移动App登录保活与活动换票全流程.md)。

## 核对结论

1. 三份缓存 HAR 共 3,354 条记录，包含 16 个不同账号的成功缓存登录。15 个使用 `uamrandcodelogin/autoLogin`，1 个使用 `uamonekeylogin/autoLogin`。16 次均为 `x-qen=14`、`x-pen=14`、`retCode=000000`，均返回一个 `Set-Cookie`。这证明录制当时的恢复成功，不能证明无限续期。
2. 16 次登录回包均没有 `refreshToken`，请求业务体也没有 refresh-token 同义字段。成功回包共同字段只有用户资料、服务器时间和 `validityTerm` 一类数据。Android 参考实现的 `refreshToken → newuamauthlogin/login` 路线与本次 iOS 捕获路线分开处理。
3. 16 次 `startInit.rspBody.ssv` 都能按值唯一匹配其 `autoLogin.envelope.xk`。对应请求的 `cid/ctid/imei` 保持相等。初始化取得的是网关上下文，仍必须由登录回包确认主会话。
4. 三份录制中共有 6 种原始 UA，客户端 `cv` 为 12.0.5 的有 13 个，为 12.5.7 的有 3 个。每笔 `cv` 都与其 UA 中的版本匹配。16 个 `cid`、16 个 `ctid`、16 个 `imei` 均各不相同，但这只证明捕获了 16 套不同上下文，不证明有 16 台物理设备，也不证明 UA 所称系统版本真实。
5. 12 次请求含非空 `reqBody.devToken`，4 次没有这个键；15 次含非空 `sysTime`，one-key 那次没有 `sysTime`，另含 `mnc1/mnc2`。全部含 `caid` 和不透明的 `cellNum` 密文。不能概括为“仅靠手机号和 xk 就能登录”，也不能凭公开加密函数推定这些录制密文的全部内部语义。
6. 2026-11-24 00:09 已有私密实测摘要为 16/16 主缓存恢复成功、完整 Cookie 字符串发生变化、捕获的 `cid` 保持相同。它没有在手机一端复核旧会话，因此不证明手机与服务端互不影响。
7. `420000` 在当前可查源码中只是“需重新验证”集合成员，没有可查的“其他设备登录”专属映射。旧报告的这一专属语义应降级。客户端设备撤销判断及服务端风控规则仍未知。

## 样本身份和覆盖范围

这里的 ordinal 为 `log.entries` 原始数组中从 1 开始的索引，`_id` 为 Proxyman 请求编号。两者不可互换。HAR 数组不是严格时间序，例如第二份文件 ordinal 317 的初始化时间晚于 ordinal 318。

| 文件 | 字节 | 条目 | SHA-256 | 成功缓存登录 |
| --- | ---: | ---: | --- | ---: |
| `app 登录缓存.har` | 17,794,322 | 1,049 | `ae680854845e6f303ef55755af78a11ffcc6ad71aea9a260c95f11656eb78ce0` | 5 |
| `app缓存登录.har` | 16,351,822 | 1,197 | `337cc50a1e23a56478047042700e98f6982faa00ae319519069e7ba1798ec53b` | 6 |
| `app 缓存登录.har` | 12,734,308 | 1,108 | `eebc54e643da601835bb9632f64c6bd6f78ae7449d62a5c9bd7e788ddda03314` | 5 |

原始文件位于用户桌面，只保留在私密数据范围。三个文件经现行 `extract_mobile_captures` 离线导入器分别解析出 5/6/5 号，总计 16 个不同账号。

| 文件 | 初始化 ordinal / `_id` | 自动登录 ordinal / `_id` | 自动登录北京时间 | 路线 |
| --- | --- | --- | --- | --- |
| `app 登录缓存.har` | 288 / 3668 | 350 / 3669 | 2026-11-22 14:36:28.672 | random-code |
| 同上 | 289 / 3824 | 351 / 3830 | 2026-11-22 14:36:35.284 | random-code |
| 同上 | 290 / 4018 | 352 / 4025 | 2026-11-22 14:36:40.573 | random-code |
| 同上 | 291 / 4313 | 353 / 4319 | 2026-11-22 14:36:46.546 | random-code |
| 同上 | 292 / 4518 | 354 / 4524 | 2026-11-22 14:36:54.876 | random-code |
| `app缓存登录.har` | 320 / 1995 | 386 / 2001 | 2026-11-22 14:32:07.136 | random-code |
| 同上 | 318 / 1453 | 387 / 1459 | 2026-11-22 14:31:46.451 | random-code |
| 同上 | 317 / 1819 | 388 / 1825 | 2026-11-22 14:32:00.293 | random-code |
| 同上 | 319 / 2132 | 389 / 2138 | 2026-11-22 14:32:12.104 | random-code |
| 同上 | 321 / 1632 | 390 / 1640 | 2026-11-22 14:31:53.422 | random-code |
| 同上 | 322 / 1117 | 391 / 1120 | 2026-11-22 14:31:29.332 | random-code |
| `app 缓存登录.har` | 275 / 2380 | 335 / 2382 | 2026-11-22 14:34:28.242 | one-key |
| 同上 | 276 / 2537 | 336 / 2542 | 2026-11-22 14:34:34.351 | random-code |
| 同上 | 277 / 2869 | 337 / 2878 | 2026-11-22 14:34:41.196 | random-code |
| 同上 | 278 / 3058 | 338 / 3065 | 2026-11-22 14:34:46.497 | random-code |
| 同上 | 279 / 3284 | 339 / 3291 | 2026-11-22 14:34:55.061 | random-code |

三份文件的 `checkIsValid` 分别为 ordinal 178/179、191、172，均为 `retCode=000000` 且无 `Set-Cookie`。没有在这三份中发现 `refreshSession`，因此这三份文件不能直接证明其续期响应行为。

## 请求和响应结构

16 个 `autoLogin` 外层共同键：

`ak/appKey/baseFrameVersion/cid/city/componentID/componentVersion/ctid/cv/en/imei/nt/packageName/prov/reqBody/sb/sn/sp/st/sv/t/tel/xc/xk`。

random-code 业务体的共同键包括 `caid/cellNum/channelId/imei/pageUrl/reqSource/sendSmsFlag/sysTime`，部分记录另有 `devToken`。one-key 包含 `caid/cellNum/channelId/imei/mnc1/mnc2/pageUrl/reqSource/sendSmsFlag`。

16 个成功回包 `rspBody` 的共同键：

`carrierOperator/cityCode/cityName/curTime/nowTime/openFamily/provinceCode/provinceName/userBrand/userLevel/userName/userStatus/userType/validityTerm`。

`validityTerm` 均为可解释为 Unix 毫秒时间的字符串，本次范围对应 2027-05-22 14:31:29 至 14:36:55。这个六个月后的字段值不是“主 Cookie 在六个月内绝不作废”的证据，撤销、设备冲突和服务端状态变化仍可另行影响会话。

所有 `startInit.rspBody.cacheInfo` 含 `cacheItem/clearAppCacheRule/sysTime`，均含 `ssv`，均无 `refreshToken`。缓存规则结构的存在不能证明缓存报告接口签发主认证。

六种原始 UA 分布：

| 原始 UA | 次数 |
| --- | ---: |
| `ChinaMobile/12.5.7 (iPhone; iOS 26.2.1; Scale/3.00)` | 1 |
| `ChinaMobile/12.0.5 (iPhone; iOS 26.2.1; Scale/3.00)` | 4 |
| `ChinaMobile/12.0.5 (iPhone; iOS 26.6.1; Scale/3.00)` | 5 |
| `ChinaMobile/12.5.7 (iPhone; iOS 26.6.1; Scale/3.00)` | 1 |
| `ChinaMobile/12.5.7 (iPhone; iOS 26.5; Scale/3.00)` | 1 |
| `ChinaMobile/12.0.5 (iPhone; iOS 26.5; Scale/3.00)` | 4 |

响应 `r-token` 的不同值数量分别为 412/446/370；这些值均未在同文件任何请求 Header 的完整值中原样出现。这是有界的相等性检查，未检查其派生、加密消费或分拆使用，不能推定客户端从不使用它。

## 既有短信登录与再次启动报告：本轮复核边界

`参考工具/har-analysis-20261121-login-autologin.md` 记录：

- `v.miguvideo.com_11-21-2026-17-48-20.har`：17:47:00.598 主动 `loginOut`；17:47:04.263 `sendMsgLoginNew`；同刻 `uamstatelogin/login=220210`；17:47:07.317 `uamthreenetworklogin/login=000000` 并下发完整 App Cookie；17:47:50.048 `refreshSession=000000`、空业务体且无 `Set-Cookie`。
- `api.share.mob.com_11-21-2026-20-07-15.har`：20:06:28.591 `startInit`；20:06:28.725 `uamrandcodelogin/autoLogin=000000` 并下发 App Cookie；20:06:33.972 `refreshSession=000000`，无 `Set-Cookie`。
- 两份报告中的短信与自动登录成功回包均没有 `refreshToken`；两份抓包中的设备相关字段一致；主 App、咪咕视频、音乐、门户、云笔记、推送各自有票据边界。

重要限制：这两个文件当前已不在用户此前指定的 `/Users/ZevinGunn/Desktop/` 原路径，针对本工作区、桌面及本地参考库的同名文件搜索也未找到。本轮将其作为既有脱敏分析结论引用，未重新解密这两个原件，也未重新计算其哈希。

旧 `docs/app登录流程接口与加密存储说明.md` 写于 2026-09-11，当时明确没有解开 App 正文。里面“无法确认算法”和“uamthreenetworklogin 仅属三网一键”的边界属于当时分析状态，不可覆盖 11 月已离线解密并观察 `verifyCode` 的结果。

## 当前实现链路及其可靠性边界

下列路径相对于 `免登录进入全球通/cookie-app`。

| 位置 | 已核对行为 |
| --- | --- |
| `integrations/lingxi-workspace/server/mobile_capture.py:89` | 对固定官方主机/路径做受限导入，业务码、完整Cookie、st=2、sendSmsFlag=0、ssv/xk、手机号、包名、cid/ctid/imei一致后才形成手机缓存记录。 |
| 同文件 `:151` | 当前手机资料只保存省、市、运营商和 `validityTerm`。 |
| 同文件 `:159` | 恢复请求重新计算报文与动态头，保留原UA；传入 `wire_request` 的 Cookie 为空；使用新的受限恢复会话。 |
| 同文件 `:185` | `startInit → 取ssv → 替换autoLogin.envelope.xk → autoLogin → 校验userName → 提取完整Set-Cookie → 返回更新上下文`。当前只更新 xk、Cookie和profile，没有按自动登录回包轮换其它不透明缓存字段。 |
| `integrations/lingxi-activities/mobile_session.py:28` | 活动模块识别 `app_context.mobile_capture`，保留原始UA、加密版本、envelope和设备上下文，避免套用Android默认参数。 |
| 同文件 `:69` | 先调用 `refreshSession`；410000或显式identity刷新才调用手机缓存恢复。正常维护只捕获返回profile。 |
| `integrations/lingxi-workspace/server/engine.py:64` | 短信成功后保存完整Cookie、`session.export_context()`和profile。 |
| 同文件 `:101` | 灵犀换票失败仅在认证类错误时恢复主App；新主凭据先落库，再重试灵犀，避免丢失已轮换材料。 |
| 同文件 `:131` | 再次导入同一HAR且未显式renew时保留已更新记录，不用旧抓包覆盖新Cookie。 |
| 同文件 `:159` | 每日主票据检查的手机缓存账号直接调用手机恢复；非捕获账号用AppLoginSession.refresh；成功保存并更新appVerifiedAt。 |
| `integrations/lingxi-activities/vendor/app_login.py:163` | Android/default短信上下文恢复 `device_id/xk/refreshToken/validityTerm/refreshed_at`；缺device_id会随机生成，长期维护应避免丢失原值。 |
| 同文件 `:175` | 只有回包实际有非空refreshToken/validityTerm时才替换旧值；不保证每次响应都有新refreshToken。 |
| 同文件 `:248` | 初始化可能下发匿名Cookie，但已有认证Cookie会被保留；ssv更新xk。 |
| 同文件 `:268` | 先refreshSession；410000或force_identity时，要求现有refreshToken才进入newuamauthlogin；loginType取决于Cookie是否含sessiontype。 |
| `integrations/lingxi-activities/bridge.py:40` | 活动模块与原工作台共享 `account:<sourceId>` 数据库锁。 |
| 同文件 `:125` | 保存前比较主凭据快照，来源已经被其它任务更新则拒绝旧快照覆盖。 |
| `integrations/lingxi-workspace/server/store.py:57` | AES-GCM加密存储，并以kind/id/owner作为AAD；日志和浏览器不应取出原始凭据。 |
| 同文件 `:86` | revision条件更新避免丢失并发改动。 |
| 同文件 `:108` | PostgreSQL advisory lock按账号scope跨服务协调。 |

本轮发现的实现关注项，尚未认定为线上已发生故障：

- `extract_mobile_captures` 从 entries 数组尾部倒序选每号首条，不按 startedDateTime 排序。样本数组已证实乱序；未来若同号有多条成功登录，可能取到时间较旧的条目。本次每号仅一条成功缓存登录，不影响本次16号计数。
- 手机恢复会重新生成传输层时间、nonce和签名，但沿用不透明 `cellNum` 密文、可选 `sysTime/devToken/caid`。11月24日实测能用不等于这些值永不过期。若某字段需要续发，必须根据新响应和客户端存储链路确定，不能自行猜测或清空。
- “新Cookie已保存”与“手机旧会话仍有效”是两个独立验收项。数据库锁只解决本系统的竞争，无法约束手机或其它外部工具对同账号的轮换。

## 已有16号手工实测的严格含义

私密文件 `.workspace/credential-health-live.json` 根键为 `runId/state/results`，16个安全结果条目共同字段为 `phoneMasked/state/code/attempts/cookieRotated/devicePreserved`。离线聚合确认：completed、16/16 valid、16/16 attempts=1、16/16 cookieRotated=true、16/16 devicePreserved=true。

生成脚本 `.workspace/credential-health-live.py:17` 对 `cookieRotated` 的定义是更新前后完整 `cookie` 字符串不相等；`devicePreserved` 的定义是更新前后 `mobile_context.envelope.cid` 相等。因此可以确认完整Cookie字符串变化，不能进一步说 JSESSIONID、UID、ticketID 每个分量都分别改变，或旧Cookie已被服务端撤销。摘要及脚本是既有运行材料，本轮未重新执行脚本。

已有报告把这次手动检测时间记为 2026-11-24 00:09；本轮没有检查09:00自动批次的数据库记录，不能据此报告09:00计划已实际成功。

## 多端共存的证据边界与建议验证

第三方工具存在、不同端均显示已登录、复用备份可打开页面，都不足以证明两端鉴权持续成功，也不能证明服务端支持任意独立设备。

可评估三种不同模式：

- 共享同一套捕获设备上下文，在服务端维护这一套票据，手机也使用这一设备的上下文。这与现有恢复实现最接近，但两端票据轮换如何互相影响仍需实测。
- 两端独立登录，各自拥有独立的设备上下文和票据。客户端本地支持设备列表不等于服务端允许所有会话同时有效。
- 手机保有主App会话，服务端只复用活动派生会话。这可能减少主App恢复次数，但活动过期仍需合法SSO，不能保证完全不触及主会话。

推荐下一步是用用户自有测试账号做最小双端观测：先分别做需鉴权的只读请求；服务端做一次普通refreshSession后再次复核手机；再做一次已有缓存恢复，复核两端；最后手机正常冷启动后复核服务端。按时间记录脱敏设备profile、凭据revision、业务码、成功响应和是否变化，不记录秘密。正常退出、独立短信重登录和手动设备撤销可能主动改变所有会话，若要检验这些条件应另列实验，不混进稳定性基线。短时通过只能支持对应时段，长期共存需连续跨日证据。

轮换几百种UA不能从上述证据得到支持。当前可复用的是每个已授权账号固定的一套捕获上下文，UA只是其中一个展示字段。随机更换UA而不一致地改变cv、st、设备上下文和请求协议，至少会制造新的兼容性变量；它是否增加风控触发本轮未测，不应写成已证实因果。

## 仍未回答的问题

- iOS的 `devToken/caid/密文cellNum` 各自承担什么认证职责，怎样从首次短信成功后本地状态生成？
- 缓存恢复回包会不会通过某些Header、Cookie属性、SDK回调返回应更新的隐藏字段？
- `validityTerm` 对应哪层有效期、撤销优先级是什么？
- 一个设备识别主键究竟由哪些字段构成；哪种登录行为使其它票据失效？
- 主App新Cookie是否使旧Cookie立即失效、保留宽限期还是可同时使用？
- 原生客户端是否消费 `r-token` 的派生值？有界的原值比对无法回答。
- 两端同时登录的实际持续时间及成功比例。现有单端HAR和16号服务端恢复均不能替代双端观测。
