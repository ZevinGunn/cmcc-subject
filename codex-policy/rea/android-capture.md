# 本机安卓模拟器抓包

## 使用

在 CMCC-PROJECT 根目录运行：

```bash
bash codex-policy/rea/android-capture.sh start
bash codex-policy/rea/android-capture.sh status
bash codex-policy/rea/android-capture.sh stop
```

默认使用独立设备 `capture-api30`：Android 11 Google APIs ARM64、2 核、2 GB 内存、720×1280、3 GB 数据分区。不启动 Android Studio，不启用摄像头和启动快照。运行时实际内存包含模拟器及辅助进程，会高于 Android 的 2 GB 分配值；本次冷启动后进程 RSS 采样合计约 2.8 GB，运行应用后的占用会变化。

`start` 启动 Proxyman 和模拟器，并调用本机 Proxyman 自带脚本，将公钥 CA 挂载为此模拟器的系统 CA，配置到 Mac 的代理。操作固定为 `emulator-5582`，执行前核对 AVD 名称，不操作 USB 真机或其他模拟器。证书挂载随模拟器冷启动失效，因此每次 `start` 都会重新配置。SSL Proxying 的域名范围由 Proxyman 原有规则决定，应在其中启用需要分析的域名。

SDK、JDK、镜像和 Proxyman 已于 2026-12-08 在本机验证。脚本使用现有安装，不自动下载其他镜像，也不更改 SELinux 策略或目标 APK。每次冷启动的 PCAP 和模拟器日志保存于 `~/.cache/cmcc-clients/captures/android-时间/`；这些目录可能包含敏感流量，不提交到 Git。`stop` 关闭此模拟器并释放内存；不会关闭 Proxyman 或停止其他项目服务。

## 2026-12-08 抓包分析

本次测试星巴克 `com.starbucks.cn` 10.33.0（8896），APK SHA-256：

```text
0e2d2bc66492a3ef8b8f7147766a42dbcb9d3006095ee3336edf89450bdaa31e
```

| 检查 | 实际结果 |
| --- | --- |
| Android 15 浏览器经过 Proxyman 访问 HTTPS | 已取得解密后的 GET 路径和 HTTP 200 |
| Android 11 默认 Java TLS 校验经过代理访问 HTTPS | HTTP 200，证书颁发者为本机 Proxyman CA，可读取响应体；未替换 TrustManager 或 HostnameVerifier |
| 启动脚本停止模拟器后重新冷启动 | 脚本退出后模拟器仍运行，重新挂载证书，默认 Java TLS 探针再次返回 200，Proxyman 确认 SSL 流量已解密 |
| Android 15 星巴克在未配置代理时启动 | 进入登录页前 SIGSEGV，SEGV_MAPERR，空指针地址 0x3dc |
| Android 11 星巴克在未配置代理时启动 | 进入登录页前 SIGSEGV，SEGV_MAPERR，空指针地址 0x1fc |
| Android 11 临时 SELinux 策略对照 | Permissive 下仍在 0x1fc 崩溃；测试后已恢复 Enforcing |
| 本次 Proxyman 中星巴克域名请求 | 未取得星巴克业务请求，尚无短信发送、验证码登录或查券的成功抓包 |

已经验证模拟器的代理与系统 CA 可用。星巴克原生启动崩溃在设置代理之前就存在，当前证据不能把崩溃归因于 Proxyman、证书安装、SELinux 拒绝或服务端风控。也不能仅凭模拟器崩溃断言应用主动检测并阻止模拟器。

完整登录分析仍需要能运行该 APK 的测试环境。此轮没有修改网页短信登录实现，也没有宣称已经恢复登录。

本机私有诊断目录：

```text
~/.cache/cmcc-clients/captures/android-20261208-210118/
```

关键文件为 `baseline-crash.txt`、`baseline-api30-crash.txt`、`selinux-comparison-crash.txt`、`system-tls-probe.txt`、`cold-start-system-tls-probe.txt`、`verified-probe-flows.json`、`https-probe-detail.json` 和 `analysis.json`。`network-api30.pcap` 含 5310 个完整数据包记录；Android 15 的 `network.pcap` 只有文件头，不能作为流量证据。其 HTTPS 解密结论来自 Proxyman 的请求记录。仅本文件与启动脚本保存到 Git，抓包与日志保留在本机缓存。
