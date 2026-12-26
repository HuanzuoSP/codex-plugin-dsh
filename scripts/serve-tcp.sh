#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --help || ${1:-} == -h || $# -gt 3 ]]; then
  echo "用法: bash scripts/serve-tcp.sh [本机内网IP] [端口] [Codex可执行文件]"
  echo "默认 127.0.0.1:4500。可通过 CODEX_BIN 指定配套 Codex。"
  if (( $# > 3 )); then exit 2; fi
  exit 0
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
host=${1:-127.0.0.1}
port=${2:-4500}
bin=${3:-${CODEX_BIN:-}}
bridge="$root/lib/tcp.js"
release="dsh-recovery/x86_64-pc-windows-msvc/release/codex.exe"

command -v node >/dev/null || { echo '找不到 Node.js' >&2; exit 1; }
[[ -f "$bridge" ]] || { echo "找不到 $bridge" >&2; exit 1; }
if [[ -z "$bin" ]]; then
  for candidate in "$root/../$release" "$root/../dsh-releases/m4-51477b0dd921/$release"; do
    if [[ -f "$candidate" ]]; then bin=$candidate; break; fi
  done
  bin=${bin:-codex}
fi
if command -v cygpath >/dev/null && [[ "$bin" == *\* || "$bin" == *:* ]]; then
  bin=$(cygpath -u "$bin")
fi
bin=$(type -P -- "$bin") || { echo '找不到 Codex，请设置 CODEX_BIN 或传入第三个参数。' >&2; exit 1; }
if command -v cygpath >/dev/null; then
  bridge=$(cygpath -aw "$bridge")
  bin=$(cygpath -aw "$bin")
fi
echo "Codex: $bin"
if [[ "$host" == 0.0.0.0 ]]; then
  echo '警告：监听所有 IPv4 网卡，请用防火墙限制来源。' >&2
fi
echo '明文 TCP，无认证。仅向可信设备开放。按 Ctrl+C 停止。' >&2
exec node "$bridge" serve-tcp "$host" "$port" "$bin"
