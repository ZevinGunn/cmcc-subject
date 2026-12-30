#!/bin/bash
set -euo pipefail
umask 077

capture_sdk="$HOME/.cache/cmcc-clients/android-sdk"
capture_jdk="$HOME/.cache/cmcc-clients/jdk/Contents/Home"
capture_avd="capture-api30"
capture_serial="emulator-5582"
capture_image="system-images;android-30;google_apis;arm64-v8a"
capture_cli="/Applications/Proxyman.app/Contents/MacOS/proxyman-cli"
capture_installer="/Applications/Proxyman.app/Contents/Frameworks/ProxymanCore.framework/Versions/A/Resources/install_certificate_android_emulator.sh"
capture_cert="$HOME/Library/Application Support/com.proxyman.NSProxy/app-data/proxyman-ca.pem"
capture_adb="$capture_sdk/platform-tools/adb"

fail() { printf '%s\n' "$*" >&2; exit 1; }

is_running() {
  [[ "$("$capture_adb" -s "$capture_serial" get-state 2>/dev/null || true)" == "device" ]]
}

check_device() {
  local actual_avd
  actual_avd="$("$capture_adb" -s "$capture_serial" emu avd name | head -n 1 | tr -d '\r')"
  [[ "$actual_avd" == "$capture_avd" ]] || fail "端口对应其他模拟器，已停止操作：$actual_avd"
}

[[ -x "$capture_adb" ]] || fail "未找到安卓 SDK：$capture_sdk"
case "${1:-start}" in
  status)
    if is_running; then
      check_device
      printf '模拟器：%s（%s）\n' "$capture_avd" "$capture_serial"
      printf '启动完成：'; "$capture_adb" -s "$capture_serial" shell getprop sys.boot_completed
      printf '代理：'; "$capture_adb" -s "$capture_serial" shell settings get global http_proxy
      printf 'SELinux：'; "$capture_adb" -s "$capture_serial" shell getenforce
    else
      printf '模拟器未运行：%s\n' "$capture_avd"
    fi
    ;;
  stop)
    if is_running; then
      check_device
      "$capture_adb" -s "$capture_serial" emu kill
    else
      printf '模拟器未运行：%s\n' "$capture_avd"
    fi
    ;;
  start)
    [[ -x "$capture_cli" && -f "$capture_installer" && -s "$capture_cert" ]] || fail "请先安装并初始化 Proxyman"
    [[ -f "$capture_sdk/system-images/android-30/google_apis/arm64-v8a/package.xml" ]] || fail "缺少 Android 11 ARM64 Google APIs 镜像"
    if ! "$capture_sdk/emulator/emulator" -list-avds | /usr/bin/grep -Fxq "$capture_avd"; then
      env JAVA_HOME="$capture_jdk" "$capture_sdk/cmdline-tools/latest/bin/avdmanager" create avd \
        --name "$capture_avd" --package "$capture_image" --device pixel_2
      python3 - "$HOME/.android/avd/$capture_avd.avd/config.ini" <<'PY'
from pathlib import Path
import sys
profile = Path(sys.argv[1])
settings = dict(line.split('=', 1) for line in profile.read_text().splitlines() if '=' in line)
settings.update({
    'hw.cpu.ncore': '2', 'hw.ramSize': '2048',
    'hw.lcd.width': '720', 'hw.lcd.height': '1280', 'hw.lcd.density': '320',
    'hw.gpu.enabled': 'yes', 'hw.gpu.mode': 'auto',
    'hw.camera.back': 'none', 'hw.camera.front': 'none',
    'hw.keyboard': 'yes', 'disk.dataPartition.size': '3G', 'showDeviceFrame': 'no',
})
profile.write_text(''.join(f'{key.strip()}={entry.strip()}\n' for key, entry in settings.items()))
PY
    fi
    if is_running; then
      check_device
    else
      capture_folder="$HOME/.cache/cmcc-clients/captures/android-$(date +%Y%m%d-%H%M%S)"
      mkdir -p "$capture_folder"
      python3 - "$capture_sdk" "$capture_avd" "$capture_folder" <<'PY'
from pathlib import Path
import subprocess
import sys
sdk, avd, folder = sys.argv[1:]
folder = Path(folder)
with (folder / 'emulator.log').open('wb') as log:
    process = subprocess.Popen([
        str(Path(sdk) / 'emulator/emulator'), '-avd', avd, '-port', '5582',
        '-cores', '2', '-memory', '2048', '-gpu', 'auto', '-no-boot-anim', '-no-snapshot',
        '-camera-back', 'none', '-camera-front', 'none', '-tcpdump', str(folder / 'network.pcap'),
    ], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
(folder / 'emulator.pid').write_text(str(process.pid) + '\n')
PY
      printf '诊断目录：%s\n' "$capture_folder"
      for ((attempt=0; attempt<90; attempt++)); do
        is_running && break
        sleep 2
      done
      is_running || fail "模拟器未连接 ADB，请检查上述 emulator.log"
      check_device
    fi
    is_booted=false
    for ((attempt=0; attempt<90; attempt++)); do
      if [[ "$("$capture_adb" -s "$capture_serial" shell getprop sys.boot_completed | tr -d '\r')" == "1" ]]; then
        is_booted=true
        break
      fi
      sleep 2
    done
    [[ "$is_booted" == "true" ]] || fail "模拟器启动未完成，请检查诊断日志"
    open -a Proxyman
    capture_port="$("$capture_cli" proxy-host | python3 -c 'import json,sys; print(json.load(sys.stdin)["port"])')"
    python3 - "$capture_port" <<'PY'
import socket
import sys
import time
for attempt in range(15):
    try:
        with socket.create_connection(('127.0.0.1', int(sys.argv[1])), timeout=1):
            break
    except OSError:
        if attempt == 14:
            raise SystemExit('Proxyman 代理端口未就绪')
        time.sleep(1)
PY
    # 系统 CA 挂载在重启后失效，每次启动均通过官方脚本重新配置，限定此模拟器。
    env ANDROID_SDK_ROOT="$capture_sdk" /bin/bash "$capture_installer" \
      --mode all --serial "$capture_serial" --ip 10.0.2.2 --port "$capture_port" --cert "$capture_cert"
    printf '抓包环境已就绪：%s，代理 10.0.2.2:%s\n' "$capture_avd" "$capture_port"
    ;;
  *) fail "用法：$0 [start|status|stop]" ;;
esac
