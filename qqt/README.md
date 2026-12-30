# 自建短信登录代理与前端项目

该目录新增了前后端两个子项目，用于通过 Node.js 代理运营方接口，实现短信验证码登录，并在 Vue3 前端中演示登录流程与用户信息查询。

## 项目结构

```
backend/   # Node.js 代理服务
frontend/  # Vue3 + Vite 前端
```

## 后端代理（backend）

### 安装依赖

```bash
cd backend
npm ci --workspaces=false
```

### 开发运行

```bash
npm run dev
```

默认监听 `http://localhost:7607`，暴露以下接口：

- `POST /api/sms/send` 发送短信验证码
- `POST /api/login` 验证码登录
- `GET  /api/user/profile` 获取登录后的用户信息
- `POST /api/logout` 退出登录

> 若部署到生产，可使用 `npm start`，并自行配置 HTTPS 证书（如使用 `pm2` 或 `systemd` 进行守护）。

## 前端项目（frontend）

### 安装依赖

```bash
cd frontend
npm ci --workspaces=false
```

### 开发运行

```bash
npm run dev
```

浏览器访问 `http://localhost:4812`，即可使用示例登录页。
前端通过 Vite 代理将 `/api` 请求转发至本地 `http://localhost:7607` 后端。

### 构建

```bash
npm run build
```

产物默认输出到 `dist/`，可部署在任意静态服务器并将 `/api` 指向后端服务。

### 前端类型与验证

账号表单输入与 Vue 解包后的行类型由 `frontend/src/types/account.ts` 定义。字段扩展按所在页面区分，倒计时秒数在响应式行中直接读取。`frontend/src/components/accountControls.ts` 按单选、布尔开关和桌面表格声明组件契约。表格与开关保留在桌面入口，避免移动页面加载桌面组件。

安装前端依赖后，在仓库根目录运行 `npm --prefix frontend run typecheck`。随后运行 `npm --prefix frontend test`，用合成数据检查领取日志和三个页面的按钮倒计时。测试只渲染按钮状态，不发短信。

### 领取日志维护

`frontend/src/composables/useRedeemLogs.ts` 统一维护 Home、DesktopView、Token 的本地领取记录。每个页面实例持有独立列表，挂载时读取 `qqt-redeem-logs`。历史数组恢复时保持原样，写入新记录时按最新在前保留 100 条。页面继续管理菜单状态与桌面、移动端样式。

在仓库根目录运行 `npm test` 检查页面接入与工作区约束。安装前端依赖后运行 `npm --prefix frontend test`，使用模拟存储和消息反馈验证日志行为，无需启动服务。

## 证书与 Cookie

- 后端默认启用 CORS 和 `withCredentials`，方便在 HTTPS 场景下透传 `xhmqqthy-user-cookie` 等登录态。
- 正式环境建议启用 HTTPS，并为 `Set-Cookie` 添加 `Secure`、`HttpOnly`、`SameSite=None` 等属性。

## 其他说明

- `backend/src/config.js` 中可自定义目标接口、SM2 公钥、AES 密钥与默认 `sspId`。
- 页面在 `frontend/src/views/`，使用 Vue 3 和 ant-design-vue。
- 在仓库根用 Node 20+ 运行 `npm test` 检查独立工作区锁文件、组件库和后端语法。两个工作区分别安装时使用各自的锁文件，根目录开发脚本依赖另外安装的 concurrently。


### 页面行为基线

`frontend/test/accountPages.test.cjs` 编译 Home、DesktopView、Token 三个真实页面的 setup，使用独立 Vue 作用域、固定日期、内存存储、模拟接口和计时器。接口替身只接受预先声明的方法，不加载真实网络客户端。覆盖单次与批量取消、业务拒绝、错误收尾、登录和资料监听次数、家庭圈缓存、移除账号、星动日及不同页面的商品选择。运行 `npm --prefix frontend test`。

现有三页的登录成功路径会读取三次资料。网络异常时默认提示含有原来的重试关键词，可能触发现有重试。以上均按原行为保留，调整需另行确认。

`useAccountLogin.ts` 维护登录表单、家庭圈成员和资料监听。每页传入本页保存函数，桌面版保留不同的提示文案和布尔开关。两个资料监听仍按原位置注册，只有第一个会同步刷新家庭圈。此模块不持有跨页面的可变账号列表。

`useRedemption.ts` 管理常规权益确认和提交。Home 采用选择项，DesktopView 和 Token 沿用固定商品。页面保留各自的日期判断来源。`useStarDay.ts` 仅供 Home 和 DesktopView 使用，独立管理星动日状态，只有 Home 会在批量处理结束后关闭设置菜单。`redeemPolicy.ts` 统一错误识别、次数与时间参数及结果提示。两条流程保留不同的资格检查、请求体、日志和收尾顺序。

`useProductCatalog.ts` 管理每个页面自己的分类缓存、候选项及默认商品。分类切换保留处理器和监听器两次查询，命中缓存后无需再访问接口。桌面版沿用实时日期限制和原有展示状态判断。单独注册商品及分类监听以保持它们相对账号监听的执行顺序。

`useAccountCards.ts` 是账号卡片及本地缓存的所有者。每个页面独立创建列表、序号和目录，按原键名恢复与保存。缓存只写允许的字段，Home 保留休息室信息且默认解锁，DesktopView 和 Token 保留旧锁定规则。构建页面专有的响应式字段仍由页面负责，验证码、计时器和临时资料不落盘。

账号恢复后的首次资料读取由 `useAccountLogin.ts` 维护，与之后的凭据监听保留各自的异常处理条件。`useTokenCopy.ts` 仅处理原有剪贴板写入和旧浏览器降级行为。Token 页的批量拼接仍归该页负责，Home、DesktopView 使用单行备用控件，Token 继续使用多行控件。

三页模板只绑定处理器和展示状态。商品选择补全由目录执行，常规、星动日统计分别由对应流程计算。前端测试包括针对三页 setup 顶层声明的 TypeScript AST 检查，阻止已经迁出的核心处理器再次在页面内定义。回归时同时运行根目录 `npm test`、`npm --prefix frontend test`、`npm --prefix frontend run typecheck` 和 `npm --prefix frontend run build`。本轮仅使用模拟接口，未对真实账号执行操作。
