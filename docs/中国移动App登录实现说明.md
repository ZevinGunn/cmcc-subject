# 中国移动 App 登录分析与 cookie-app 实现说明

版本：V1.0  
分析日期：2026-11-14  
样本：`/Users/ZevinGunn/Library/Mobile Documents/com~apple~CloudDocs/中国移动登录山西移动兑换.har`

## 结论

本次 HAR 展示的是中国移动 App 原生认证协议，不是 `wx.10086.cn/website/bind` 网页短信登录。原生链路包含：

```text
sendMsgLoginNew
  -> uamstatelogin/login
  -> uamthreenetworklogin/login
  -> checkUID
  -> getSecretSecurityConfig / getBigNetToken
```

核心接口都位于 `client.app.coc.10086.cn`，请求体和响应体是 `x-qen=14` 保护下的二进制密文再 Base64 传输。每个请求都带动态 `x-time`、`x-nonce`、`xs`、`x-sign` 和会话相关 `x-token`。HAR 能确认请求顺序和外层字段，但不能从历史密文独立推导出当前版本 App 的密钥派生、签名原文和业务明文。

因此，项目没有把历史 `x-token`、签名或密文固化进服务端，也没有把现有网页短信登录冒充为 App 原生登录。当前可稳定落地的是“中国移动 App 会话导入”：用户在官方 App 完成登录后，把包含 `JSESSIONID` 和 `UID` 的完整 Cookie 导入 cookie-app，系统加密保存并用于旧版 App 业务单点登录。

## HAR 中确认的接口

| 方法 | 路径 | 作用 | 外层请求/响应 |
| --- | --- | --- | --- |
| POST | `/biz-orange/LN/uamrandcode/sendMsgLoginNew` | App 登录短信验证码路径 | `x-qen=14`，密文字符串 |
| POST | `/biz-orange/LN/uamstatelogin/login` | 登录状态机/验证码登录分支 | `x-qen=14`，密文字符串 |
| POST | `/biz-orange/LN/uamthreenetworklogin/login` | 三网或一键登录分支 | 需要 App 侧额外上下文 |
| POST | `/biz-orange/LN/uamrandcodelogin/autoLogin` | 恢复已有登录态 | 依赖已有 App 材料 |
| POST | `/biz-orange/LN/checkUIDAction/checkUID` | 校验 UID 与会话 | 不能单独建立登录态 |
| POST | `/ServiceControl/SC/secret/getSecretSecurityConfig` | 获取安全协商材料 | 不应当当作长期密钥保存 |
| POST | `/leadeon-abilityopen-biz/BN/obtainToken/getBigNetToken` | 获取短期能力 Token | 不能当作长期 Cookie |

## 动态请求头

| 字段 | 说明 |
| --- | --- |
| `x-qen` | 样本固定为 `14`，选择原生报文保护协议 |
| `x-token` | 动态会话/密钥封装材料，每次会话可能变化 |
| `x-time` | 13 位毫秒时间戳，参与防重放校验 |
| `x-nonce` | 单请求随机数，重试时必须重新生成 |
| `xs` | 32 位十六进制动态校验字段 |
| `x-sign` | 32 位十六进制动态签名字段 |
| `Cookie` | 可能为空，也可能包含 `JSESSIONID`、`UID`、`ticketID` |

HTTP 200 只表示网关返回了密文，必须由官方运行时解密后，再依据业务码和 `checkUID`/只读用户接口确认登录成功。

## 与现有网页登录的区别

| 类型 | 端点 | 体格式 | 当前 cookie-app 状态 |
| --- | --- | --- | --- |
| 网页 10086 短信登录 | `wx.10086.cn/website/bind/sendMsg`、`bindAccount/new` | 网页脚本 AES + 动态 CSRF/风控参数 | 已支持 |
| App 原生短信登录 | `client.app.coc.10086.cn/biz-orange/LN/*` | `x-qen=14` 动态协议 | 仅能由官方 App 运行时完整复现 |
| App 会话导入 | 用户提供 App 登录后的 `JSESSIONID/UID` Cookie | 加密存储，按需用于单点登录 | 已新增 |
| 山西移动专区 | `wap.sx.10086.cn/h/coin/rest/v1/l/login4app4sec` | DES-ECB/PKCS7，密钥由专区前端提供 | 与 App 主登录分开 |

## cookie-app 新增实现

### 前端入口

账号登录弹窗新增“中国移动 App”方式。输入完整 App Cookie 后，前端调用：

```text
POST /api/accounts/:accountId/app-cookie
Content-Type: application/json

{
  "cookie": "JSESSIONID=...; UID=...; ticketID=...",
  "publicLinkId": "可选专属链接上下文"
}
```

前端只显示保存结果，不回显服务端已保存的凭据。输入至少需要 `JSESSIONID` 和 `UID`，缺少时直接返回 `INVALID_APP_COOKIE`。

### 存储

App 原生 Cookie 不写入网页 `cookieEnc`，也不写入 CMCC 业务 `cmccAppCookieEnc`，而是放在现有加密 `loginMetaEnc` 中的私有字段：

```text
cmccNativeAppCookie
cmccNativeAppCookieUpdatedAt
```

数据库使用项目现有的 AES-256-GCM 凭据加密；账号摘要只返回 `hasCmccNativeAppCookie` 和更新时间，不返回 Cookie 内容。

### 旧版业务使用

旧版已订业务准备会话时，凭据优先级为：

```text
本次显式导入的旧版 Cookie
 -> 已保存的中国移动 App 原生 Cookie
 -> App Token 单点登录
 -> 现有网页/10086 Cookie 维护链路
```

App 原生 Cookie 会作为 `/website/sso/sessionAPP` 的会话材料使用。最终仍以旧版页面返回的用户号码、CSRF 和分类配置验证通过为准；仅保存 Cookie 不代表一定有效。

## 为什么暂时没有直接实现 App 验证码登录

还缺少以下任一项即可继续实现并验证原生短信登录：

1. 与当前 App 版本匹配、允许服务端调用的官方认证 SDK/安全模块，能够生成 `x-qen=14` 报文；或
2. 一次完整的新鲜测试登录过程，包含脱敏前的运行时协议输入输出：安全配置协商、发送验证码请求、验证码登录请求、响应解密结果和 `checkUID` 成功结果；或
3. 官方提供的原生登录接口文档，明确 `x-token` 派生、`xs/x-sign` 签名原文、密钥生命周期和请求体字段。

单独再提供一份历史 HAR、手机号、验证码、固定 `x-token` 或固定密文不足以实现，因为这些值具有短期、会话绑定和防重放属性。

## 安全与验证约束

- 不在日志、前端 localStorage、URL 或 API 响应中记录 App Cookie、`x-token`、签名、验证码和短期 Token。
- 每次原生请求重试都必须重新生成时间戳、随机数和签名；不能重放 HAR。
- 保存后必须调用旧版页面或只读验证接口确认号码匹配；失败时显示“App 会话无效”，不能显示“登录成功”。
- App 原生 Cookie、网页 10086 Cookie、CMCC 业务 Cookie 和活动 Token 分开存储、分开维护，不能互相替代。
