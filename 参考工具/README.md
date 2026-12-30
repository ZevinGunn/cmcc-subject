# 本地参考工具

本目录保存用于后续功能增强和接口分析的第三方参考项目。参考项目保持独立 Git 仓库，不直接合并到 CMCC-PROJECT 的运行代码中。

## 已拉取项目

| 项目 | 本地路径 | 来源 | 当前提交 |
| --- | --- | --- | --- |
| REA | 参考工具/rea | https://github.com/morluto/rea | d6f88becd531cabafca1d968b89cf7fc77a80041 |
| cmcc-auto-checkin | 参考工具/cmcc-auto-checkin | https://github.com/yupaiLy/cmcc-auto-checkin | b2cef5b1a2c788df3ff4d6f0f948667f960a2dcf |

## REA 本地应用状态

- Node.js 22.23.4 已安装，REA 生产构建已通过。
- Codex MCP 已写入 /Users/ZevinGunn/.codex/config.toml，对应命令使用本地 参考工具/rea/scripts/rea.mjs mcp。
- REA skill 已安装到 /Users/ZevinGunn/.agents/skills/reverse-engineer-anything，状态为 aligned。
- 配置备份位于 /Users/ZevinGunn/.codex/config.toml.rea.backup。
- 修改 Codex 配置后通常需要重启 Codex 会话，新的 MCP 工具才会出现在当前会话中。
- 当前未安装 Hopper、Ghidra、JADX、Kuna，因此原生二进制和 Android 深度分析能力暂不可用；这不影响静态 JavaScript/Web 分析。

可用检查命令：

    cd /Users/ZevinGunn/CMCC-PROJECT/参考工具/rea
    /Users/ZevinGunn/.nvm/versions/node/v22.23.4/bin/node scripts/rea.mjs doctor --format json

## cmcc-auto-checkin 本地环境

- Python 3.10.13 隔离环境：参考工具/cmcc-auto-checkin/.venv310。
- requests、cryptography 已安装，主要 Python 脚本已通过 compileall 和 --help 冒烟检查。
- 未创建真实 config.json，没有写入手机号、App Token、Cookie、JWT 或推送凭据。
- 运行前应只使用本人账号和本人抓包得到的凭据，并先使用 --dry-run 检查状态。

示例：

    cd /Users/ZevinGunn/CMCC-PROJECT/参考工具/cmcc-auto-checkin
    .venv310/bin/python cmcc_sign.py --config config.json --dry-run
    .venv310/bin/python cmcc_wed.py --config config.json --dry-run

这些命令不会替代现有 cookie-app 的账号管理和权限控制，也不会自动执行真实签到、领奖、秒杀、抽奖、充值或订购行为。后续若要接入现有项目，应先完成接口、凭据生命周期、频率限制和失败回滚的独立评估。

## 版本与文件管理

参考项目保持各自的上游 Git 历史；依赖目录、构建缓存和 Python 虚拟环境不作为主仓库源码提交。任何后续修改应先在参考仓库内验证，再以最小变更方式迁移到目标项目。

## CMCC 与自动任务开放仓库参考库

建议纳入分析的公开仓库已保存到本机参考库 `/Users/ZevinGunn/.local/share/cmcc-activity-reference/externals`。它们保持独立 Git 历史，不直接进入运行代码。

| 项目 | 本地参考目录 | 分析用途 | 状态 |
| --- | --- | --- | --- |
| `mli84/cmcc-auto-checkin` | `externals/mli84_cmcc_auto_checkin` | 中国移动活动、autoLogin、会话轮换 | 完整克隆 |
| `Rex-Du/cmcc-auto-web` | `externals/rex_du_cmcc_auto_web` | 旧分支差异 | 完整克隆 |
| `1009394958/10086-checkin` | `externals/1009394958_10086_checkin` | Quantumult X 历史协议 | 完整克隆 |
| `ChinaTelecomOperators/ChinaMobile` | `externals/china_telecom_operators_chinamobile` | 文档和许可证观察 | 完整克隆 |
| `Eitan-S-23/china-mobile-10086-checkin-autojs` | `externals/eitan_s_23_china_mobile_autojs` | Android UI 兜底 | 完整克隆 |
| `QikaiXu/migu-sign` | `externals/qikai_xu_migu_sign` | 咪咕历史接口 | 完整克隆 |
| `charyzhai/migu-sign` | `externals/charyzhai_migu_sign` | 咪咕 Fork 差异 | 完整克隆 |
| `njc-myself/migu-sign` | `externals/njc_myself_migu_sign` | 咪咕 Fork 差异 | 完整克隆 |
| `3238614968/caiyun` | `externals/3238614968_caiyun` | 多账号 Worker、队列和咪咕 Provider | API 重点快照 |
| `weieast1314/carrier-usage-skill` | `externals/weieast1314_carrier_usage_skill` | Provider、会话隔离和脱敏 | 完整克隆 |
| `KD-happy/KDCheckin` | `externals/kd_happy_kdcheckin` | 青龙多账号与通知 | 完整克隆 |
| `sxx1314/dailycheckin` | `externals/sxx1314_dailycheckin` | 旧版任务编排 | 完整克隆 |

详细能力矩阵、许可证观察、凭据风险和复用边界见 [cmcc-open-repos-analysis.md](./cmcc-open-repos-analysis.md)。机器可读来源清单见 [cmcc-open-repos-manifest.json](./cmcc-open-repos-manifest.json)。

## 主 App 缓存与活动协议参考

2026-11-24 的[登录保活与活动换票全流程](../docs/中国移动App登录保活与活动换票全流程.md)汇总当前集成的灵犀版本、自动签到脚本、16号缓存 HAR 和内测 APK 证据。配套的[活动与加解密目录](../docs/中国移动活动协议与加解密目录.md)、[缓存证据附录](../docs/中国移动App缓存登录证据附录.md)及静态接口 JSON 用于后续接入；其中明确区分源码实现、历史实测和待验证的双端共存条件。
