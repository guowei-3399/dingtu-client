# 定途 Linux 服务器 CLI 客户端使用手册（`dingtu`）

> 适用环境：Ubuntu / Debian / CentOS / Rocky Linux / AlmaLinux / Alpine（`x86_64/amd64` 与 `aarch64/arm64`）  
> 核心特点：纯 Go 静态单二进制零依赖 + 内置 `sing-box 1.14.2` · 固定本机代理入口 `127.0.0.1:17899` · 10 分钟租约热切不断流

---

## 一、一键安装与升级（无需手动下载压缩包）

在 Linux 服务器终端直接执行以下命令（会自动识别 `amd64` / `arm64`、校验官方内置 SHA-256、安装 `/usr/local/bin/dingtu` 与 `/usr/local/lib/dingtu/sing-box` 并配置 `systemd` 服务）：

```bash
curl -fsSL https://dingtu.noyapi.cn/downloads/install-dingtu-cli.sh | sudo bash
```

- **Docker / Alpine / 无 `systemd` 环境**：追加 `--no-systemd` 参数即可：
  ```bash
  curl -fsSL https://dingtu.noyapi.cn/downloads/install-dingtu-cli.sh | bash -s -- --no-systemd
  ```
- **升级版本**：再次执行同一行一键安装命令即可原地升级并自动重启 `dingtu.service`。
- **权限与目录隔离说明**：
  - 使用 `root` / `sudo`（及 `systemd` 服务）时，状态与加密凭据保存在 `/var/lib/dingtu/`（目录权限 `0700`），本地控制 Socket 为 `/run/dingtu/dingtu.sock`；
  - 使用普通用户运行时，凭据保存在 `~/.config/dingtu/`，Socket 为 `$XDG_RUNTIME_DIR/dingtu/dingtu.sock`。**注意：`login` 与 `up` / `daemon` 需在同一个用户下运行**（推荐统一使用 `sudo` / `root` 配合 `dingtu.service`）。

---

## 二、登录与注销账号

### 1. 标准无头设备码登录（推荐，默认方式）

```bash
sudo dingtu login
```

终端会直接显示 **8 位授权短码**（如 `ABCD-EFGH`）、直达网址与终端二维码：
1. 用手机微信/浏览器扫描终端二维码（或用电脑打开 `https://dingtu.noyapi.cn/device`）；
2. 登录定途账号后核对短码并点击 **「允许授权」**；
3. 服务器终端会自动感知确认并保存加密设备凭据（`systemd-creds` 或绑定本机 `machine-id` 的 AES-256-GCM 密文）。

> 提示：如果 SSH 客户端字体导致半块字符二维码错位，可加 `--ascii` 参数切换为纯 ASCII 字符二维码：`sudo dingtu login --ascii`。

### 2. 备选 PKCE 登录方式（无需扫码）

- **SSH 端口转发登录**：
  ```bash
  sudo dingtu login --mode ssh-forward --port 18923
  ```
  按提示在本地电脑运行 `ssh -N -L 18923:127.0.0.1:18923 user@server`，并在本地浏览器打开授权链接点击允许。
- **手动粘贴回调 URL 登录**：
  ```bash
  sudo dingtu login --mode manual
  ```
  在任意浏览器打开提示链接点击允许后，60 秒内把地址栏跳转后的 `http://127.0.0.1:18923/callback?code=...` 完整复制粘贴回终端。

### 3. 退出登录

```bash
sudo dingtu logout
```
自动停止隧道、向服务端吊销当前设备会话并清除本机加密凭据。

> **席位规则提示**：个人版（`personal`）同一时间最多允许 **1 台终端**在线，新设备登录会自动顶替旧个人设备；如同时使用桌面端与服务器，请使用企业版账号。

---

## 三、启动、后台守护与自检

### 方式 1：使用 `systemd` 后台常驻（生产服务器推荐）

```bash
# 启动并设为开机自启
sudo systemctl start dingtu

# 查看服务运行状态与实时日志
sudo systemctl status dingtu
sudo journalctl -u dingtu -f
```

### 方式 2：使用 CLI 命令控制

```bash
# 若 systemd 已在运行，dingtu up 会通过本地 Socket 指挥后台守护建连；
# 若未启动 systemd，dingtu up 会在当前终端前台运行（按 Ctrl+C 停止）
sudo dingtu up

# 停止隧道并释放 127.0.0.1:17899
sudo dingtu down

# 查看认证状态、隧道模式、分配出口、剩余流量与租约到期时间
sudo dingtu status
sudo dingtu status --json
```

### 如何快速确认 Linux 定途是否在运行？

按以下任意一条检查（前 3 项最直观）：

```bash
# 1. 查看 systemd 守护服务（正常应显示 active (running)）
sudo systemctl status dingtu

# 2. 查看定途实时运行与出口状态（正常应见 隧道状态: running、分配出口 与 剩余流量）
sudo dingtu status

# 3. 核查本机 127.0.0.1:17899 是否正在监听，以及进程是否存活
ss -tlnp | grep 17899
pgrep -af dingtu
```

### 端到端诚实自检（强烈建议每次建连后跑一次）

```bash
sudo dingtu check
```

会依次核验：
1. 控制面连通性与延迟、服务器时钟校准偏差；
2. 本机 `127.0.0.1:17899` 数据面监听状态；
3. 通过 `127.0.0.1:17899` 实际探测出口公网 IP（`api.ipify.org`）与目标 HTTPS（`claude.ai`）连通性。

---

## 三点五、Antigravity（`agy`）账号 RT 免浏览器授权导入

面向无头 Linux 服务器 / SSH 无法弹出本地 `127.0.0.1` 浏览器回调、或缺少桌面 `gnome-keyring` 的场景，可直接将已有 Antigravity 账号的 Google Refresh Token（`1//...`）或桌面端导出的凭据 JSON 导入 Linux 本机。

- **安全红线**：`dingtu agy import-rt` **强制经本机 `127.0.0.1:17899` 专属出口** 向 Google 换票；若定途隧道未启动则直接拒绝，绝不走宿主机直连泄露真实 IP。
- 若使用 `sudo` 执行，会自动识别 `SUDO_USER` 并写入该普通用户的 `~/.gemini/` 目录（避免误写到 `/root/`），也可用 `--user <用户名>` 或 `--home <目录>` 指定。

```bash
# 1. 推荐：通过标准输入管道导入（不会把 RT 留在 shell 历史命令中）
printf '%s' '1//0g...' | sudo dingtu agy import-rt --stdin

#    若当前无定途代理，可追加 --direct 直连导入单个账号：
printf '%s' '1//0g...' | dingtu agy import-rt --direct --stdin

# 2. 查看当前 Antigravity 凭据与本地代理状态（不回显任何 Token 明文）
dingtu agy status

# 3. 带专属代理运行 agy
dingtu run -- agy

# 4. 如需清理已导入的 agy 凭据
dingtu agy clear
```

---

## 三点六、无定途代理 · 多账号加密隔离与轮换（`dingtu rotate`）

如果当前服务器上**没有登录定途、没有启动隧道/代理**（或只想使用纯账号切换），可以直接使用 `dingtu rotate` 管理多个 Antigravity RT 账号：

- **无需定途登录与 `127.0.0.1:17899`**：默认直连向 Google 换票（可选 `--proxy <url>` 指定外部代理）；
- **多账号严格物理隔离**：所有 RT 保存在本机 AES-256-GCM 加密保险库 `~/.config/dingtu/agy-vault.enc`（`0600`），每个账号自动分配**互不相同的 7 项 `DeviceIdentity`（`installation_id` / `machineid` / `telemetry.*` / `device_id_salt`）与独立目录笼 `~/.config/dingtu/agy-profiles/<accountId>/`**，轮换时自动原子替换并清理陈旧 `credential-user-scope`，防止跨号串联。

```bash
# 1. 批量导入多条 RT（多行文件、管道或 JSON 数组均可，推荐管道/文件防止历史泄露）
cat <<'EOF' | dingtu rotate import --stdin
1//0g账号A的RefreshToken
1//0g账号B的RefreshToken
EOF

# 或单条导入并起别名
printf '%s' '1//0g账号C的RefreshToken' | dingtu rotate import --stdin --name acc3

# 2. 查看隔离池内所有账号（显示激活标记、邮箱、设备指纹前 8 位，绝不回显 Token）
dingtu rotate list

# 3. 无参一键顺序轮换到下一个健康账号（失效账号自动记错跳过）
dingtu rotate

# 4. 按 ID / 邮箱 / 别名切换到指定账号
dingtu rotate use --no-refresh acc3

# 5. 直接在独立隔离笼（独立 HOME/XDG）中运行命令（完全不注入代理、支持并发多开）
dingtu rotate run --account acc3 -- agy
dingtu rotate run --account next -- agy

# 6. 移除指定账号及其专属隔离目录笼
dingtu rotate remove acc3
```

---

## 四、四种业务接入用法

定途 Linux CLI 默认使用 **`safe_tunnel` 模式**，仅在回环地址 **`127.0.0.1:17899`** 提供混合 HTTP / SOCKS5 代理（绝不暴露到 `0.0.0.0` 公网）。

### 1. 单条命令零侵入运行（最常用）

```bash
sudo dingtu run -- claude
sudo dingtu run -- curl -s https://api.ipify.org
```

- 自动为子进程注入 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY=socks5h://127.0.0.1:17899`、`NO_PROXY` 与 `NODE_USE_ENV_PROXY=1`。

### 2. 在当前 Shell 会话全局生效

```bash
eval "$(dingtu env)"
curl https://api.anthropic.com
```
（Fish Shell 使用：`dingtu env --shell fish | source`）

### 3. 在代码 / SDK / 工具中直接配置代理地址

- HTTP / HTTPS 代理：`http://127.0.0.1:17899`
- SOCKS5（含远程 DNS 解析）：`socks5h://127.0.0.1:17899`

### 4. Docker / Kubernetes Sidecar 模式

在同 Pod 或 `--network container:dingtu-sidecar` 共享网络命名空间内运行业务容器，业务容器直接配置 `HTTPS_PROXY=http://127.0.0.1:17899` 即可（参考仓内 `deploy/Dockerfile.sidecar`）。

---

## 五、流量增购与套餐续费（终端二维码 + 自动恢复）

当账号未开通套餐、已到期或剩余流量不足时，直接在服务器终端执行：

```bash
# 增购流量包
sudo dingtu topup

# 开通新套餐或续费套餐
sudo dingtu renew
```

1. 终端会输出对应的直达付款链接与清晰 Unicode 二维码；
2. 使用手机扫码打开网页完成支付宝付款；
3. CLI 默认每 **5 秒**自动检测一次订单到账状态（如需跳过等待可加 `--no-wait`）；检测到付款生效后，**自动重载配置并恢复隧道**，无需人工重启。

---

## 六、排障与常用错误码速查

### 导出脱敏诊断信息

```bash
sudo dingtu doctor
```
仅输出客户端版本、存储后端、`sing-box` 路径、网络拓扑（物理网卡与物理 DNS）、错误码与 `request_id`，**严禁包含任何 Token、私钥或代理密码**，可直接复制发给技术支持。

### 常见错误码处理

| 错误码 / 现象 | 原因 | 解决方法 |
| --- | --- | --- |
| `AUTH_REQUIRED` / `SESSION_INVALID` | 未登录或设备会话已被吊销/顶替 | 运行 `sudo dingtu login` 重新扫码授权 |
| `unsubscribed` / `subscription_expired` | 账号未开通套餐或已到期 | 运行 `sudo dingtu renew` 扫码付款开通 |
| `TRAFFIC_QUOTA_EXHAUSTED` | 当前周期流量已耗尽 | 运行 `sudo dingtu topup` 增购流量包 |
| `THIRD_PARTY_TUN_CONFLICT` | 宿主机同时运行了 Clash / Tailscale / WireGuard 等 TUN | 停用第三方 TUN，或使用 `safe_tunnel` 模式 |
| `PROXY_PORT_IN_USE` | 本机 `17899` 端口被占用 | `ss -lntp \| grep 17899` 排查冲突进程后释放 |
| `PROXY_BINARY_UNAVAILABLE` | 缺少 `/usr/local/lib/dingtu/sing-box` | 重新运行一键安装脚本补齐 |
