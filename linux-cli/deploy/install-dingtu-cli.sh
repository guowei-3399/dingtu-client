#!/usr/bin/env bash
set -euo pipefail

# Dingtu Linux Server CLI One-Click Installer
# Usage: curl -fsSL https://dingtu.noyapi.cn/downloads/install-dingtu-cli.sh | sudo bash

DEFAULT_VERSION="@@VERSION@@"
DEFAULT_SHORTSHA="@@SHORTSHA@@"
DEFAULT_SHA256_AMD64="@@SHA256_AMD64@@"
DEFAULT_SHA256_ARM64="@@SHA256_ARM64@@"

BASE_URL="${DINGTU_DOWNLOAD_BASE:-https://dingtu.noyapi.cn/downloads}"
VERSION="${DINGTU_VERSION:-$DEFAULT_VERSION}"
SHORTSHA="${DINGTU_SHORTSHA:-$DEFAULT_SHORTSHA}"
ENABLE_SYSTEMD=1

for arg in "$@"; do
  case "$arg" in
    --no-systemd) ENABLE_SYSTEMD=0 ;;
    --systemd) ENABLE_SYSTEMD=1 ;;
    -h|--help)
      echo "用法: curl -fsSL ${BASE_URL}/install-dingtu-cli.sh | sudo bash"
      echo "可选参数: --no-systemd (不安装 systemd 服务)"
      exit 0
      ;;
  esac
done

if [[ "$VERSION" == @@* || "$SHORTSHA" == @@* ]]; then
  echo "错误: 请使用官方已发布的 install-dingtu-cli.sh 安装脚本。" >&2
  exit 1
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]] && [[ ! -w /usr/local/bin ]]; then
  echo "错误: 安装到 /usr/local/bin 需要 root 权限，请使用:" >&2
  echo "  curl -fsSL ${BASE_URL}/install-dingtu-cli.sh | sudo bash" >&2
  exit 1
fi

UNAME_ARCH="$(uname -m)"
case "$UNAME_ARCH" in
  x86_64|amd64)
    ARCH="amd64"
    EXPECTED_SHA="$DEFAULT_SHA256_AMD64"
    ;;
  aarch64|arm64)
    ARCH="arm64"
    EXPECTED_SHA="$DEFAULT_SHA256_ARM64"
    ;;
  *)
    echo "错误: 不支持的 CPU 架构: $UNAME_ARCH (仅支持 x86_64/amd64 与 aarch64/arm64)" >&2
    exit 1
    ;;
esac

if [[ -n "${DINGTU_VERSION:-}" || -n "${DINGTU_SHORTSHA:-}" ]]; then
  EXPECTED_SHA=""
fi

ARCHIVE="dingtu-cli-${VERSION}-${SHORTSHA}-linux-${ARCH}.tar.gz"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    echo "错误: 需要 curl 或 wget 来下载安装包。" >&2
    exit 1
  fi
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "错误: 系统缺少 sha256sum 或 shasum 校验工具。" >&2
    exit 1
  fi
}

echo ">>> [1/4] 识别架构 ${ARCH}，正在下载 ${ARCHIVE} ..."
download_file "${BASE_URL}/${ARCHIVE}" "${TMP_DIR}/${ARCHIVE}"

if [[ -z "$EXPECTED_SHA" || "$EXPECTED_SHA" == @@* ]]; then
  download_file "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"
  EXPECTED_SHA="$(awk -v f="$ARCHIVE" '$2==f {print $1}' "${TMP_DIR}/SHA256SUMS.txt" | head -n1)"
  if [[ -z "$EXPECTED_SHA" ]]; then
    echo "错误: 未能从 SHA256SUMS.txt 获取 ${ARCHIVE} 的校验值。" >&2
    exit 1
  fi
fi

echo ">>> [2/4] 校验安装包 SHA-256 ..."
ACTUAL_SHA="$(compute_sha256 "${TMP_DIR}/${ARCHIVE}")"
if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
  echo "错误: SHA-256 校验失败！" >&2
  echo "  期望: $EXPECTED_SHA" >&2
  echo "  实际: $ACTUAL_SHA" >&2
  exit 1
fi

echo ">>> [3/4] 解压并安装 dingtu + sing-box 1.14.2 ..."
tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "$TMP_DIR"
install -d -m 0755 /usr/local/bin /usr/local/lib/dingtu
install -m 0755 "${TMP_DIR}/dingtu" /usr/local/bin/dingtu
if [[ -f "${TMP_DIR}/sing-box" ]]; then
  install -m 0755 "${TMP_DIR}/sing-box" /usr/local/lib/dingtu/sing-box
fi

echo ">>> [4/4] 配置运行状态目录与系统服务 ..."
install -d -m 0700 /var/lib/dingtu
if [[ "$ENABLE_SYSTEMD" -eq 1 ]] && [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  if [[ -f "${TMP_DIR}/dingtu.service" ]]; then
    install -m 0644 "${TMP_DIR}/dingtu.service" /etc/systemd/system/dingtu.service
    systemctl daemon-reload
    systemctl enable dingtu.service >/dev/null 2>&1 || true
    if systemctl is-active --quiet dingtu.service; then
      systemctl restart dingtu.service
    fi
    echo "    systemd 服务 dingtu.service 已就绪（开机自启）。"
  fi
fi

echo ""
echo "=== 定途 Linux CLI v${VERSION} (${SHORTSHA}) 安装完成 ==="
echo "下一步："
echo "  1. 登录授权（手机扫码/浏览器确认）: dingtu login"
echo "  2. 启动隧道（默认 127.0.0.1:17899） : dingtu up   (或 systemctl start dingtu)"
echo "  3. 运行命令或导出环境变量         : dingtu run -- <命令>"
echo "                                       eval \"\$(dingtu env)\""
echo "  4. 流量增购 / 套餐续费             : dingtu topup / dingtu renew"
