# 北京移动业务与权益快捷入口

聚合两个北京移动页面来源，提供搜索、收藏、关联页面查看、微信免登录入口和独立增量导入：

- 业务：`service.bj.10086.cn/nwt/portal/assets/js/index-*.js`
- 权益：`xcxp.bj.10086.cn/rights-front/dist/umi.js`

业务使用 History 路由地址，权益使用 `index.html#/path` Hash 路由地址。两个目录分别保存版本历史和回滚快照。

## 山西移动快捷入口

第三个页签“山西业务”提供 248 个页面、9 个业务分类，支持名称/name/路径搜索、收藏、最近访问和链接复制。可用 `/?catalog=shanxi` 直接进入。三个动态路由会先要求填写参数，再打开或复制生成的地址。

山西目录通过只读接口 `/api/shanxi/catalog` 提供，与北京导入管理分开保存。来源为 2026-11-15 整理的两个本地 H5 脚本清单；主站使用 `/h/index.html#`，活动任务使用 `/h/actask/index.html#`。脚本中的配置并不代表页面当前仍开放或账号具备办理资格。

更新目录时，先用仓库 `docs/山西移动H5页面路径20261115/extract-routes.cjs` 生成 `routes.json`，再在本项目目录运行：

```bash
node scripts/build-shanxi-catalog.mjs /path/to/routes.json
npm test
```

生成的 `backend/data/seed-shanxi-catalog.json` 随代码发布，服务启动后缓存于内存。更新需重载 `bjcmcc-route-hub`。可设置 `ROUTE_HUB_FRONTEND_DIST` 为独立构建目录，在发布前隔离验证页面。

## 本地开发

```bash
npm run install:all
npm run dev
```

- 前端开发服务：`http://127.0.0.1:5180`
- 后端及生产静态站点：`http://127.0.0.1:8790`

## 测试与构建

```bash
npm test
npm run build
npm start
```

导入管理口令依次读取 `ROUTE_HUB_ADMIN_PASSWORD`、项目管理后台的 `MANAGER_PASSWORD`。生产环境由 PM2 管理，公网地址为 `https://bjcmcc.1008086.xyz/`。

### 目录与原始脚本回归

`npm test` 会检查随仓发布的两份北京目录，核对路由、权限、重复记录和导入统计，并用合成脚本测试解析器。原始脚本未随目录分发。可将 `BMCC_BUNDLE_FILE` 和 `RIGHTS_BUNDLE_FILE` 分别指向生成两个目录时的原始文件，再运行同一命令。测试按活动导入记录的 `sourceHash` 校验版本。缺少文件时对应项显式跳过，指定错误版本则失败。测试不下载或执行脚本。
