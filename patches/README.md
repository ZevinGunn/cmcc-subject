# 2026-12-30 源码快照

GitHub 的 `main` 保存可检出的源码。根仓和本地子仓的提交历史、运行账户、抓包、日志、数据库与环境文件留在本机。部署前需准备实际环境配置。

| 本地项目 | 取自提交 |
| --- | --- |
| 根仓 | `67407e17d97c` |
| cmcc-notice | `9cf38c33d379` |
| 好礼多多本地版查询 | `fefb0c562a8b` |
| 免登录进入全球通 | `ca3d35ae1217` |
| 免登录进入全球通/cookie-app | `0146e1d9ba5f` |
| qqt | `f6360a088c30` |
| qqtlocal-rights | `302fcf6d7c58` |

子仓以普通目录归档，架构归属表按快照的目录结构登记。沿用原快照的配置脱敏。旧快照中独立保留的 qqt-cmicrwx 页面和权益库与 `4fd8f962` 内容一致。架构例外清单逐项记录这些归档文件已有的 35 组页面重复和 1 组库内重复。业务源码以外的历史归档不能用于覆盖运行目录。

## 独立仓库的修改

两个补丁只包含相对上游版本的净变化，保留文件模式、删除和重命名。在对应仓库的独立工作树中应用，每个补丁只使用一次。还原需要已有的上游提交。

| 项目 | 上游基准提交 | 本地提交数 | 还原后的 Git 树 |
| --- | --- | ---: | --- |
| [caiyun](caiyun.patch) | `655a908f7ae9b5b58a2413828039c818f7aeee9a` | 5 | `7eb0db15dc90ca991591ff0f671d38c1be7fa4fd` |
| [cmcc_workspace](cmcc_workspace.patch) | `24af63fc21844313f78e7540279d407edb89ec9f` | 23 | `42d2bb9368a99981d91e073530143e6cf5d41937` |

在独立仓库中指定补丁的绝对路径和表中对应的基准提交。下例会新建一个工作树，保留原工作目录的修改。

```sh
git worktree add --detach ../source-restore "$base" &&
git -C ../source-restore apply --check --index "$patch" &&
git -C ../source-restore apply --index "$patch" &&
git -C ../source-restore write-tree
```

最后一行输出应与表中 Git 树完全相同。
