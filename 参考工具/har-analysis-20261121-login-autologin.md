# 152****4812 首次验证码登录与再次打开 App 自动登录分析

分析日期为 2026 年 11 月 21 日。报告只记录脱敏后的请求结构、字段名、时间顺序和响应状态。原始 HAR、手机号、验证码、Cookie、Token、签名和加密正文保留在用户本机，不写入仓库。

## 结论

- 按请求自身的 `startedDateTime` 排序，`v.miguvideo.com_11-21-2026-17-48-20.har` 是短信验证码登录链路，`api.share.mob.com_11-21-2026-20-07-15.har` 是再次打开 App 时的自动登录链路。两个文件名和“第一次、第二次”的描述顺序相反。
- 两条链路都使用同一台 iPhone 环境。可见的设备型号、系统版本、客户端版本、地区字段、设备派生标识和初始化返回的 `xk` 指纹一致。两个 HAR 中的用户身份也一致，号码在报告中统一写为 `152****4812`。
- 短信登录由 `sendMsgLoginNew`、`uamstatelogin/login` 和 `uamthreenetworklogin/login` 组成。真正落地新 App 会话的是 `uamthreenetworklogin/login`，它返回 `retCode=000000` 并通过 `Set-Cookie` 签发完整会话组合。
- 自动登录由 `startInit` 和 `uamrandcodelogin/autoLogin` 组成。`startInit` 返回初始化配置和 `ssv`，其值被后续自动登录请求作为 `xk` 使用。`autoLogin` 返回 `retCode=000000`，同样签发完整会话组合。
- 两个样本的 `refreshSession` 均返回 `retCode=000000`，响应中的 `rspBody` 为空字符串，响应没有 `Set-Cookie`。当前证据显示它在有效会话上做维护校验，未观察到它轮换 `JSESSIONID、UID、ticketID`。
- 两个 HAR 的原文中没有 `refreshToken`、`accessToken`、`refresh_token` 或 `access_token` 这些可见字段。对 App 网关的加密响应解密后，`startInit`、`autoLogin`、短信登录成功响应和 `refreshSession` 响应也没有 `refreshToken`。
- 本地参考项目保存了 `refreshToken` 字段，并在 `refreshSession` 返回 `410000` 时调用另一个鉴权续期接口。这个续期分支属于参考代码和其他版本协议，当前两个 HAR 没有抓到对应接口，不能把它当成本次短信登录已经取得了 refreshToken 的证据。
- App 会话、咪咕视频会话、咪咕音乐会话、门户登录会话和推送设备会话属于不同认证域。它们在抓包中各自使用不同的 Cookie、Header 和 Token，不能合并成一套凭据。

## 文件指纹

| 文件 | HAR 条目 | 文件大小 | SHA-256 | 原始 UTC 范围 | 北京时间范围 |
| --- | ---: | ---: | --- | --- | --- |
| `api.share.mob.com_11-21-2026-20-07-15.har` | 370 | 11,567,600 字节 | `1b5d583bc2d7f45b2610effac50fbb20a8d62baeb3300cd501adf5e00d8475d9` | 12:06:28.154 至 12:06:51.448 | 20:06:28.154 至 20:06:51.448 |
| `v.miguvideo.com_11-21-2026-17-48-20.har` | 523 | 17,742,728 字节 | `ed1921e34844e780237ab58e5dcfd733ddf856ae09955d7a657731b3cc24a486` | 09:47:00.598 至 09:47:50.048 | 17:47:00.598 至 17:47:50.048 |

两个 HAR 都由 Proxyman 6.17.0 导出。HAR 条目的存储顺序不是时间顺序，分析时间线时按 `startedDateTime` 排序。

REA 的 HAR 解析器对这两个文件返回了格式错误，因为部分 `timings` 含负数。这个问题影响工具的 HAR 校验，不影响本报告使用文件中的请求、响应和正文进行离线解析。

## 短信验证码登录链路

来源文件为 `v.miguvideo.com_11-21-2026-17-48-20.har`。以下时间为北京时间。

| 时间 | 请求 | 观察结果 |
| --- | --- | --- |
| 17:47:00.598 | `POST client.app.coc.10086.cn/SessionServer-orange/loginOut` | 解密后 `retCode=000000`，旧会话退出成功。请求使用的是旧的 Cookie 组合。 |
| 17:47:04.263 | `POST client.app.coc.10086.cn/biz-orange/LN/uamrandcode/sendMsgLoginNew` | 解密后 `retCode=000000`，短信发送入口成功。没有签发 App Cookie。 |
| 17:47:04.263 | `POST client.app.coc.10086.cn/biz-orange/LN/uamstatelogin/login` | 解密后 `retCode=220210`，返回“当前用户非停机用户”。随后仍继续进入三网登录，因此这个结果没有阻断本次登录。 |
| 17:47:07.317 | `POST client.app.coc.10086.cn/biz-orange/LN/uamthreenetworklogin/login` | 解密后 `retCode=000000`、`retDesc=SUCCESS`。响应通过 `Set-Cookie` 签发 `JSESSIONID、UID、ticketID` 以及会话属性。 |
| 17:47:08.638 至 17:47:10.554 | `obtainToken/getBigNetToken` 多次调用 | 使用新 App 会话做业务能力 Token 获取。每次请求的 `x-token、xs、x-sign、x-nonce` 都重新计算。 |
| 17:47:09.508 | `GET mgsv.miguvideo.com/user/v1/user-info/` | 使用咪咕视频 `userToken`、`userId`、`userinfo` 和 `sign`，与 App Cookie 分属不同域。 |
| 17:47:09.264 | `POST api.miguvideo.com/login/migutokenforencrypt` | 返回 `LOGIN_SUCCESS`，生成咪咕视频 `userToken`。响应中的有效期字段对应北京时间 2026 年 12 月 21 日 17:47:09。 |
| 17:47:10.375 | `GET c.musicapp.migu.cn/user/h5/cube/token-validate/v1.0` | 返回 `code=000000`，返回同一用户的 `userId、passId、usessionId`，同时通过响应头和 Cookie 设置 `pacmtoken`。 |
| 17:47:10.277 | `POST p.10086.cn/wap/v1/entrance/login` | 返回 `msgCd=WAP00000`，生成门户侧 `authToken`。该值随后被同域 `entrance/query` 请求消费。 |
| 17:47:10.435 | `POST note.mcloud.139.com/noteServer/api/authTokenRefresh.do` | 请求和响应都为加密正文。响应头中的 `app_auth` 和 `note_token` 发生新值写入，属于 139 云笔记会话。 |
| 17:47:10.068、17:47:48.155 | `POST client.app.coc.10086.cn/SessionServer-orange/checkIsValid` | 两次解密后都为 `retCode=000000`，说明新 App 会话在这两个时间点均通过校验。 |
| 17:47:50.048 | `POST client.app.coc.10086.cn/biz-orange/DN/refreshSession` | 解密后 `retCode=000000`、`retDesc=SUCCESS`，未返回新的 `Set-Cookie`。 |

### 短信登录请求体

短信发送请求使用明文手机号字段作为外层业务参数的一部分，正文经过 App 网关加密。真正的三网登录请求包含以下可见字段结构。

- 外层设备与版本字段，包括系统版本、设备型号、客户端版本、地区、设备派生标识和 `xk`
- `reqBody.cellNum`，长度约 172 的加密号码
- `reqBody.verifyCode`，长度为 6 的验证码
- `reqBody.devToken`
- `reqBody.channelId=1`
- `reqBody.pageUrl=CF00400`
- `reqBody.sendSmsFlag=0`
- `reqBody.caid`，包含版本和设备能力标识

短信发送接口的 `reqBody.cellNum` 是明文号码字段，三网登录接口的 `reqBody.cellNum` 是加密号码字段。两者不能直接当作同一种请求体处理。

### 登录成功后的 Cookie

短信登录成功响应中的 `Set-Cookie` 包含以下结构。

- `JSESSIONID`，36 个字符
- `UID`，32 个字符
- `Comment=SessionServer-unity`
- `Path=/`
- `HTTPOnly`
- `ticketID`，本样本为 8 个字符
- `Secure`

这三个身份 Cookie 在后续约 110 条请求中被原值重复使用。当前样本没有显示 `uamthreenetworklogin/login` 之后立刻再通过 `refreshSession` 换出另一套 Cookie。

## 再次打开 App 的自动登录链路

来源文件为 `api.share.mob.com_11-21-2026-20-07-15.har`。以下时间为北京时间。

| 时间 | 请求 | 观察结果 |
| --- | --- | --- |
| 20:06:28.591 | `POST client.app.coc.10086.cn/biz-orange/DN/init/startInit` | 请求使用匿名初始化参数，解密后 `tel` 为占位号码。响应 `retCode=000000`，返回初始化配置、`cacheInfo`、系统时间和 `rspBody.ssv`。 |
| 20:06:28.725 | `POST client.app.coc.10086.cn/biz-orange/LN/uamrandcodelogin/autoLogin` | 解密后 `retCode=000000`、`retDesc=SUCCESS`。请求包含加密 `reqBody.cellNum`、`sendSmsFlag=0`、`pageUrl=overtime`、`reqSource=init`，响应签发新的 App Cookie。 |
| 20:06:29.514 至 20:06:33.036 | `obtainToken/getBigNetToken` 多次调用 | 使用自动登录后的 App 会话获取业务 Token。 |
| 20:06:30.244 | `POST .../sdkAuth/domain/login` | 10086 SDK 音视频域登录。正文和响应都使用 `cmccBody` 加密字段，没有 App Cookie 的 `Set-Cookie`。 |
| 20:06:32.822 | `POST client.app.coc.10086.cn/SessionServer-orange/checkIsValid` | 解密后 `retCode=000000`、`retDesc=success`。此时请求已使用自动登录签发的 Cookie。 |
| 20:06:33.337 | `GET c.musicapp.migu.cn/user/h5/cube/token-validate/v1.0` | 返回 `code=000000`，设置新的 `pacmtoken` 并生成新的 `usessionId`。 |
| 20:06:33.972 | `POST client.app.coc.10086.cn/biz-orange/DN/refreshSession` | 解密后 `retCode=000000`、`retDesc=SUCCESS`，未返回新的 `Set-Cookie`。 |
| 20:06:46.003 至 20:06:51.448 | `cache_server/api/cache/encrypt/reportV2` | 多次发送加密缓存报告。另有 `h.app.coc.10086.cn` 同名请求，查询串的字段结构包含会话 Cookie 名称。该请求表现为缓存同步或缓存报告，不能仅凭 HTTP 200 认定它完成了认证续期。 |
| 20:06:45.699 至 20:06:46.075 | `service.bj.10086.cn/nwt/sso/touchLogin` | 生成门户侧 `BJJTNToken` 并落地门户 Cookie。这个会话用于门户业务，和 App Cookie 分属不同认证域。 |

### 自动登录请求体

`autoLogin` 的解密请求体包含以下结构。

- 外层 `tel` 为真实号码，`reqBody.cellNum` 为约 172 个字符的加密号码
- `reqBody.imei`、设备型号、系统版本、客户端版本、地区和设备派生标识
- `reqBody.sysTime`
- `reqBody.channelId=1`
- `reqBody.pageUrl=overtime`
- `reqBody.reqSource=init`
- `reqBody.sendSmsFlag=0`
- `reqBody.caid`
- `xk` 与 `startInit` 响应中的 `rspBody.ssv` 指纹一致

自动登录成功响应包含用户状态、地区、当前时间、`nowTime` 和 `validityTerm`。本样本的 `validityTerm` 对应北京时间 2027 年 5 月 21 日 20:06:29。它是服务端返回的有效期字段，不能单独证明 Cookie 在该时间之前一定可用。

### 自动登录后的 Cookie

自动登录响应中的 `Set-Cookie` 结构与短信登录成功响应相同，包含 `JSESSIONID、UID、ticketID` 和会话属性。自动登录签发的这一组 Cookie 在后续约 104 条请求中被复用。

## Cookie、Token 和会话边界

| 认证域 | 观测字段 | 产生位置 | 后续消费位置 | 结论 |
| --- | --- | --- | --- | --- |
| 中国移动 App 主会话 | `JSESSIONID、UID、ticketID` | `uamthreenetworklogin/login` 或 `uamrandcodelogin/autoLogin` 的 `Set-Cookie` | `client.app.coc.10086.cn`、`10086.online-cmcc.cn:20010`、`wx.10086.cn` 等 | 需要整体保存。只保存 `JSESSIONID` 会丢失 `UID` 或 `ticketID`。 |
| App 请求签名上下文 | `x-qen、x-time、x-nonce、x-token、xs、x-sign` | 每个 App 网关请求 | 下一条 App 网关请求 | 这些值按请求变化。`r-token` 在响应中每次都不同，两个 HAR 都没有观察到它被原值放入后续请求。 |
| App 有效期字段 | `validityTerm` | 自动登录和短信登录成功响应 | 本地状态判断 | 只观察到返回值，没有观察到服务端如何单独使用它。 |
| 咪咕视频会话 | `userToken、userId、userinfo、sign` | `api.miguvideo.com/login/migutokenforencrypt` | `mgsv.miguvideo.com` 的 `usertoken` 等请求头 | 与 App Cookie 不同。样本中的 `userToken` 有独立过期时间。 |
| 咪咕音乐会话 | `pacmtoken、usessionId、passId` | `c.musicapp.migu.cn/user/h5/cube/token-validate/v1.0` | 咪咕音乐 Cube 接口 | 两个 HAR 的 `userId、passId` 相同，但 `usessionId` 和 `pacmtoken` 都重新生成。 |
| 10086 门户会话 | `authToken、sid、BJJTNToken、PORTALSESSION` | `p.10086.cn` 和 `service.bj.10086.cn` | 同域门户接口 | 属于门户或业务页面会话，不能替代 App Cookie。 |
| 139 云笔记会话 | `app_auth、note_token` | `authTokenRefresh.do` 响应头 | 139 云笔记接口 | 单独加密和轮换。 |
| 推送设备会话 | `uploadToken、device/login` 相关加密字段 | `push.it.10086.cn` | 推送设备接口 | 只负责消息设备注册，不能作为 App 登录凭据。 |

## refreshToken 是否存在

### 当前 HAR 直接观察

两个 HAR 的原文中没有出现 `refreshToken`、`accessToken`、`refresh_token` 或 `access_token` 这些字段名。对 App 网关响应解密后，以下响应均没有 `refreshToken`。

- `startInit`
- `uamrandcodelogin/autoLogin`
- `uamrandcode/sendMsgLoginNew`
- `uamstatelogin/login`
- `uamthreenetworklogin/login`
- `refreshSession`
- `checkIsValid`

`uamrandcodelogin/autoLogin` 和 `uamthreenetworklogin/login` 的成功响应都返回了用户资料和 `validityTerm`，没有返回 refreshToken。

### 本地参考代码的差异

参考项目的 `app_login.py` 在 `AppLoginSession` 中保存 `refresh_token`，并在 `refreshSession` 返回 `410000` 时调用 `/biz-orange/LN/newuamauthlogin/login`，请求体包含加密号码、`refreshToken`、设备字段和 `sendSmsFlag=0`。项目还会在成功响应中回写新的 `refreshToken` 和 Cookie。

这部分实现说明服务端可能存在另一条身份续期协议，但当前两个 HAR 没有抓到 `/biz-orange/LN/newuamauthlogin/login`，也没有抓到含 refreshToken 的成功响应。因此本次证据支持的结论是，样本中的自动登录依赖加密号码、`xk` 和设备上下文直接签发 App 会话，不能证明它依赖短信登录时取得的 refreshToken。

另外，参考代码写的是 `/biz-orange/LN/uamonekeylogin/autoLogin`，本次 HAR 记录的是 `/biz-orange/LN/uamrandcodelogin/autoLogin`。两者名称和业务组件不同，不能直接把参考代码中对 one-key 接口的实测结论套到本次 random-code 组件上。

## 是否每次保活都会生成新的 Session 或 Token

当前样本能确认的状态如下。

- `autoLogin` 和短信登录成功都会生成新的 `JSESSIONID、UID、ticketID`，并在后续请求中使用。
- `refreshSession` 成功时没有 `Set-Cookie`，后续没有观察到新的 App Cookie 组合。
- `refreshSession` 的 `r-token` 会变化，但它只出现在响应头，当前两个 HAR 没有出现原值被下一次请求重复提交的证据。它可能是网关响应侧的滚动令牌或校验结果，消费方式需要额外的连续抓包才能确认。
- 咪咕音乐每次 `token-validate` 都会得到新的 `usessionId` 和 `pacmtoken`，即使 App 主会话没有变化。
- 咪咕视频在短信登录样本中从 `migutokenforencrypt` 得到独立的 `userToken`，它的有效期字段约为一个月，与 App Cookie 生命周期分开。
- `validityTerm` 是登录成功响应中的有效期记录。它和 Cookie 轮换不是同一个现象。

如果服务端当前只保存导入 HAR 时的旧 Cookie，而没有持久化登录成功响应里的完整 `Set-Cookie`、最新 `xk`、设备上下文和业务域 Token，后续维护可能使用旧会话。反过来，单纯重复调用 `refreshSession` 也不能替代登录成功后的 Cookie 保存和业务域重新换票。

## 多设备登录与会话作废

本次样本能确认一次主动退出和一次新会话签发。`loginOut` 成功后，短信登录返回另一组 `JSESSIONID、UID、ticketID`。样本没有出现“其他设备登录”“设备被顶下线”或安全风控错误码，因此无法从这两个文件推断服务端采用哪个字段判定另一设备登录，也无法证明多设备同时在线是否被允许。

能观察到的是，签名上下文包含设备型号、系统版本、客户端版本、设备派生标识、`imei` 或设备标识、`cid/ctid`、地区和 `xk`。这些字段参与请求封装和签名，具备设备绑定的外观。是否用于单设备约束、如何触发旧会话失效，仍需要经过授权的对照抓包或服务端明确错误响应才能确认。

参考项目把 `420000` 列入“需要重新验证”的状态集合，但当前可查源码没有将它专属映射为“其他设备登录”，本次 HAR 也没有该状态。2026 年 11 月 24 日复核时，不能据此码单独判断异地登录，具体原因仍需真实响应文案或客户端调用链。补充证据见[登录保活与活动换票全流程](../docs/中国移动App登录保活与活动换票全流程.md)。

## 对服务端实现的落地建议

1. App 会话按一个完整版本保存 `JSESSIONID、UID、ticketID、Cookie 属性、xk、设备上下文、客户端版本和 `validityTerm`。不要把三个 Cookie 拆成互不关联的字段。
2. 每次收到登录或自动登录响应时，先校验解密后的 `retCode=000000`，再原子写入完整 Cookie 和上下文。写入成功后再更新灵犀、咪咕和其他业务域的派生凭据。
3. `refreshSession` 只作为维护检查。收到 `000000` 时同步响应侧状态，收到明确会话超时码时再进入身份续期或短信验证分支。
4. 如果以后抓到含 `refreshToken` 的成功响应，按账号和凭据版本保存，并在身份续期响应返回新值时替换旧值。没有 refreshToken 的旧记录不要无限重试身份续期。
5. `cache_server/api/cache/encrypt/reportV2` 作为缓存报告或同步链路单独记录。不要把它的 HTTP 200 当作 App 登录成功，也不要用它替代 `checkIsValid` 和 `refreshSession`。
6. App 主会话和咪咕视频、咪咕音乐、门户会话分别维护过期状态。一个业务域过期时只刷新该域，除非 App 主会话明确返回需要重新验证。
7. 自动登录、短信登录和维护任务统一写完整日志，至少记录账号脱敏标识、请求路径、业务码、Cookie 版本、业务域 Token 版本、开始和结束时间。日志中不保存正文、验证码、签名和完整凭据。

## 尚未由这两个 HAR 证明的事项

- `refreshToken` 是否在其他登录分支、其他客户端版本或未解密的 SDK 辅助响应中生成。
- `r-token` 是否由客户端持久化后参与下一次请求。
- `validityTerm` 对应的是 Cookie 的硬过期、账号身份的有效期，还是 App 自身的刷新窗口。
- `420000` 等需重新验证状态是否与 `cid、ctid、imei、xk` 等设备字段关联，以及具体原因如何区分。
- `cache_server/reportV2` 保存了哪些缓存条目，以及缓存条目是否会在后续启动时直接驱动自动登录。
- `api.miguvideo.com/login/migutokenforencrypt` 与 10086 SDK `domain/login` 之间的内部凭据传递关系。当前能确认两者都参与咪咕或音视频初始化，但没有把双方的加密 `cmccBody` 解开成同一凭据。

继续验证这些问题需要新的、时间连续的授权抓包。应至少覆盖一次 `refreshSession` 返回超时、一次成功身份续期和一次自动登录失败，并只保留脱敏后的字段结构。

## 参考代码位置

- `/Users/ZevinGunn/.local/share/cmcc-activity-reference/lingxi-workspace/app_login.py` 中的 `wire_request`、`AppLoginSession.initialize` 和 `AppLoginSession.refresh`
- `/Users/ZevinGunn/.local/share/cmcc-activity-reference/lingxi-workspace/session_maintenance.py` 中的周期维护、失败重试和 Cookie 版本检查
- `/Users/ZevinGunn/.local/share/cmcc-activity-reference/lingxi-workspace/README.md` 中的账号数据库、主会话维护和共享凭据说明
- `/Users/ZevinGunn/.local/share/cmcc-activity-reference/externals/mli84_cmcc_auto_checkin/cmcc_session.py` 中的 one-key 自动签发参考。该文件使用的 `uamonekeylogin/autoLogin` 与本次 HAR 的 `uamrandcodelogin/autoLogin` 不是同一组件名称。
