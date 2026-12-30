# 欢畅流量翻番活动订购

更新：2026-11-15。

入口：“业务订购”→展开全部→“欢畅流量翻番”。也可在北京移动活动配置中选择“欢畅流量翻番活动”。必须先登录北京移动；复用已在线核验的登录缓存。

## 产品行为

1. 查询当前账号的实时活动信息，显示脱敏账号、资格、已订购状态、承诺金额、赠送流量和提前退订合约款。
2. 可选择10/15/20/30/40/60/80/100GB档位，或编辑`productCode`与承诺消费`plan_fee`。应用修改后显示手动来源，重新勾选同意并输入“确认订购”。
3. 提交后按运营商返回决定是否进入短信确认，发送并校验6位验证码，再次提交原参数。
4. 展示运营商成功、失败或结果待确认，以及完整脱敏提交响应和最终回调。验证码错误可继续输入，不强制结束。
5. 所有最终结果均支持“重新开始”，消息框增加“返回业务订购”，清理当前订购状态后保留账号选择。

官方资格`00`为可办、`11`为已办理。资格不通过时仍可尝试，最终由运营商判断；初始化缺字段时可以人工补齐。参数未应用或缺少有效资源编码/金额时禁用提交。金额不随档位自动推断；支持非负金额，最多两位小数。

## 配置与协议

预设：`activityName=enjoyTrafficDoubling`、`packageId=55412`、`packageCode=HCLLFF26`、`pitemShowCode=KT`。

该业务没有`proType`。自动模式通过`HCLLFFInitData`将当前号码返回的`productCode`写入`productShowCode`，将`plan_fee`写入`mtOtherParams=1-<plan_fee>`。自动快照15分钟失效后需重新查询。不能用通用`initMProductCommonData`代替。

手动模式由编辑控件设置`trafficParameterSource=manual`，后端验证完整参数后允许尝试，不要求匹配自动快照；来源标记不发往运营商。用户给出的8个候选资源编码及证据边界见协议说明，不将这些编码当作固定`packageId=55412`。

修改参数前先撤销旧远端短信上下文，随后清空验证码、短信发送状态和确认信息。再提交取得新`typeKey`并发送验证码。初始化原文、资格和已办理状态保留；手填金额和候选流量单独显示，其他资费及合约款不推断。

沿用`/api/bmcc-activity-order/sessions/:id/activity`、`submit`、`order-sms`、`confirm`，以及既有账号权限、短信防重、参数确认和结果组件。共享backend复用`compositeCommit`和`showBLJG`；不新建另一套登录实现。

详细接口、入参、回调和证据边界见共享项目的[协议与实现说明](../../../bj-mobile-business-local/docs/欢畅流量翻番订购协议与实现.md)。历史HAR未提供浏览器临时AES明文密钥，本文没有把HTTP200推断成真实办理成功。

## 验证

- backend：`npm test`，含`test/trafficDoubling.test.js`。
- cookie-app：`node --import tsx --test api/tests/bmcc-traffic-doubling.test.ts`。
- 页面：在本地Vite服务上运行`src/tests/bmcc-traffic-doubling-browser.mjs`，所有API被拦截模拟，禁止访问外部接口。
- 发布：`npm run release`执行类型、API/UI、发布测试、构建及本机/公网版本和静态内容核验。

模拟覆盖成功、失败、待确认、错码后重试、8档位、手填编码和金额、缺字段后补齐、旧短信失效、390px及1440px、响应和重新开始。正式账号真实受理需另行核实，本轮没有实际办理。
