# 定途 Linux 服务器 CLI 客户端 (`dingtu`)

面向无头（Headless）Linux VPS、云主机与容器 Sidecar 的定途受控独享代理与隧道客户端，纯 Go 静态单二进制（`CGO_ENABLED=0`，零外部运行时依赖），兼容 Ubuntu / Debian / CentOS / Rocky / Alpine (musl) 的 `amd64` 与 `arm64` 环境。

## 快速开始

```bash
# 1. 无头设备码登录（终端展示 8 位短码与手机可扫二维码）
dingtu login

# 2. 启动安全隧道（默认 safe_tunnel，仅监听 127.0.0.1:17899）
dingtu up

# 3. 零侵入运行命令或导出环境变量
dingtu run -- claude
eval "$(dingtu env)" && curl https://api.anthropic.com

# 4. 诚实出口与全链路自检
dingtu status
dingtu check

# 5. 无头 Linux 导入 Antigravity (agy) Refresh Token（经 127.0.0.1:17899 安全换票，或加 --direct 直连）
printf '%s' '1//...' | dingtu agy import-rt --stdin
dingtu agy status
dingtu run -- agy

# 6. 无定途代理 · 多账号加密隔离与一键轮换（无需登录定途）
printf '%s\n%s\n' '1//rt-1' '1//rt-2' | dingtu rotate import --stdin
dingtu rotate list
dingtu rotate
dingtu rotate run --account next -- agy

# 7. 增购流量包 / 续费套餐（展示直达短链 + 终端二维码，并自动等待到账恢复）
dingtu topup
dingtu renew
```

> 使用 `dingtu agy` / `dingtu rotate` 换票功能前，请按需在环境变量中配置自备 OAuth Client：
> `export DINGTU_AGY_OAUTH_CLIENT_ID=...` 与 `export DINGTU_AGY_OAUTH_CLIENT_SECRET=...`。

开源版仅包含标准代理通道 `safe_tunnel`（`127.0.0.1:17899`）；强代理 TUN 与高级防风控模块仅在官方发行版提供，详见 https://dingtu.noyapi.cn。
