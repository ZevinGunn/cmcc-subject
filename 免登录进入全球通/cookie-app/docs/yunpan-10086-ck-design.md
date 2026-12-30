# 云盘、全球通与 10086 凭据链路

## 结论

当前有效链路分为三段，不能把不同阶段的 `sourceId` 混用：

1. 云盘登录后调用用户域 `querySpecTokenV2`，请求体只传 `{"toSourceId":"001003"}`。该票据用于进入全球通专区或全球通星动日。
2. QQT 跳转地址固定使用 `targetSourceId=001191`。它是全球通入口的目标参数，不是云盘 `querySpecTokenV2` 的 `toSourceId`。
3. 全球通会话建立后，调用 `getCmpSSOTokenNew.action`，请求体使用 `targetid=017018`，再访问 `wx.10086.cn/website/sso/netUni` 获取 10086 会话 Cookie。

云盘直接请求 `toSourceId=017018` 的方案已经停用。代码中不再保留该路径，也不再生成云盘直达 `wx.10086.cn` 的链接。

## 云盘登录到全球通

```mermaid
sequenceDiagram
  participant U as 用户
  participant FE as 工作台
  participant API as cookie-app
  participant Y as yun.139.com 用户域
  participant Q as qqt.cmicrwx.cn

  U->>FE: 输入手机号和云盘验证码
  FE->>API: POST /api/accounts/yunpan/login
  API->>Y: permission/v1.0/login
  Y-->>API: authToken、token、Authorization
  API->>Y: POST /user/querySpecTokenV2 {toSourceId: "001003"}
  Y-->>API: 云盘业务票据
  API-->>FE: 生成 QQT SSO 链接
  FE->>Q: ssoTokenLogin.action(token, targetSourceId=001191)
  Q-->>FE: 全球通页面和全球通 Cookie
```

### 全球通专区

```text
backUrl=https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/index2.html?sspId=75983
```

### 全球通星动日

```text
backUrl=https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=66050
```

工作台生成链接时每次重新调用 `querySpecTokenV2`，不缓存短时业务票据。账号保存的是加密云盘会话和经验证的全球通 `qqtAccessToken`，页面不会暴露云盘 `Authorization` 或真实票据。

## 全球通到 10086

全球通会话建立后，后端使用当前账号的 `qqtAccessToken` 调用：

```http
POST https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/getCmpSSOTokenNew.action
Content-Type: application/x-www-form-urlencoded

targetid=017018
```

返回的全球通侧票据进入：

```text
https://wx.10086.cn/website/sso/netUni
```

请求参数为：

```text
net_token=<getCmpSSOTokenNew 返回值>
netUniBackUrl=<目标 10086 页面>
```

随后跟随 `wx.10086.cn` 的重定向并收集 `shareToken`、`d.sid` 等 Cookie。保存前必须完成以下验证：

- Cookie 至少包含 `shareToken` 和 `d.sid`。
- `wx.10086.cn/website/spa/main/newHome` 返回的号码与账号手机号一致。
- 10086 核心查询返回成功业务码。
- Cookie 具备可解析的有效期。

任何一项失败都不能覆盖账号已有的有效凭据。

## 云手机和云应用

云盘会话可以直接签发云服务票据：

```json
{"toSourceId":"001216"}
```

云手机链接使用 `cloud.139.com`，目标参数为 `001216`。云应用先调用 `tokenValidate`，再调用 `getRcsToken` 获取 `001304` 临时票据，最终生成 `capp.139.com` 链接。

全球通账号没有云盘会话时，仍可以沿用已有 QQT 票据流程。账号同时存在云盘和 10086 凭据时，云盘凭据优先用于生成新目标票据，10086 CK 继续用于需要 10086 会话的业务。

## 错误诊断

### 云盘接口返回“暂无权限”

先检查目标是否为 `001003` 或 `001216`。`017018` 对云盘接口属于已停用的直换 10086 目标，不能根据该错误推断云盘登录失效。

### 云盘登录成功但 10086 CK 置换失败

这表示云盘登录和全球通票据可能已经成功，失败点在全球通会话验证、`getCmpSSOTokenNew`、`wx.10086.cn` 重定向或 Cookie 验证中的某一步。日志只记录目标、HTTP 状态、业务状态、响应编码和 Cookie 名称，不记录票据、验证码、Cookie 值或 Authorization。

### 云盘会话过期

`querySpecTokenV2` 返回 HTTP 401 或业务码 `1010010015` 时标记云盘会话失效。HTTP 403 或业务拒绝必须保留为目标权限或上游拒绝，不能直接当作登录过期。

## 代码入口

- `api/services/yunpan10086.ts` 负责云盘短信登录、登录态保存、`querySpecTokenV2` 和目标票据签发。
- `api/services/yunpanSso.ts` 负责 QQT 全球通链接、云手机和云应用链接，以及全球通会话建立。
- `api/services/qqtSso.ts` 负责全球通 `getCmpSSOTokenNew.action`、10086 SSO 跳转和 Cookie 验证。
- `api/services/cmccCookieRecovery.ts` 负责云盘会话到全球通再到 10086 CK 的续期编排。

## 测试边界

单元测试全部使用脱敏票据和模拟上游响应，不发送真实短信、不访问真实活动、不保存真实 Cookie。真实账号测试需要由用户在浏览器中完成滑块和验证码，服务端日志只用于定位阶段和上游状态。
