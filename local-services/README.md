# 本地移动项目服务

2026-12-09 核验。四个项目均有完整源码；caiyun 原有目录只有参考快照，本次已补齐 master 分支的完整 Git 仓库。快照不作为服务源码。

| 项目 | 本地源码 | 已验证入口 | 源码版本 |
| --- | --- | --- | --- |
| x-dr/cmcc_workspace | `../cmcc_workspace` | http://127.0.0.1:5500 | `24af63f`；已有 Docker 实例健康 |
| pppyl/lingxi-workspace | `~/.local/share/cmcc-activity-reference/lingxi-workspace` | http://127.0.0.1:5501 | `dff8b7e`；独立 Python 服务 |
| 3238614968/caiyun | `../caiyun` | http://127.0.0.1:5502 | `655a908`；本地源码构建 |
| mli84/cmcc-auto-checkin | `~/.local/share/cmcc-activity-reference/externals/mli84_cmcc_auto_checkin` | `./local-services/checkin.sh --help` | `6d72c7a`；CLI，无原生 Web 服务 |

## 启动与运行

在 CMCC-PROJECT 根目录执行 `bash local-services/start.sh`。该入口只启动指定服务，使用现有镜像和配置，不更新上游或重启其他业务。

pppyl 使用 PM2 `reference-lingxi-workspace`，Python 环境在 `~/.local/share/cmcc-local-services/lingxi-venv`，独立数据在同目录的 `lingxi-data`。运行配置见 `ecosystem.config.cjs`；已保存 PM2 进程清单。不能与 x-dr 或 cookie-app 共用数据库，否则可能重复执行自动任务。

mli84 使用同目录下 `checkin-venv`。命令入口支持上游参数，默认查看帮助：

```bash
bash local-services/checkin.sh --help
```

此脚本未新增定时器，未自动导入运营账号。执行任务前应明确指定配置及操作范围；`--dry-run` 也可能向上游查询状态。

caiyun 的前端、API、Worker、MySQL、Redis、Grafana 已由上游部署脚本启动。API 就绪检查为 `http://127.0.0.1:18080/readyz`，Worker 为 `http://127.0.0.1:18081/readyz`。账号为新建本地管理账号 `admin`；随机管理密码和数据库密钥只保存在 `caiyun/.env`，不要提交该文件。只监听本机入口，HTTP 本地配置已启用。

caiyun 服务使用独立 Docker 数据卷。初始化迁移仅作用于本次新建的 caiyun 数据库，不修改 cookie-app 的数据库。上游当前 Docker 构建没有注入 Git 构建标识，就绪接口中的 commit 显示 unknown；源码版本以仓库 HEAD 为准。

服务启动验证未执行真实签到、领奖、抢购或短信发送，也未将 cookie-app 账号复制进新的上游实例。新增实例需要分别接入账号后才能执行业务。

## 依赖安装

pppyl 与 mli84 按各自源码的 requirements.txt 安装，使用 Python 3.12 的独立虚拟环境。网络切换时 mini-racer 的 IPv6 下载停滞，本次用 IPv4 完成官方 wheel 下载后安装。

caiyun 使用 `CI=true bash scripts/deploy-compose.sh --local`，本机端口设置为 5502/18080/18081；配置只生成一次。Docker 服务带自动重启策略；本机 Docker 运行后可恢复。
