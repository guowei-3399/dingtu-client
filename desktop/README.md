<div align="center">

<img src="assets/branding/dingtu-round-transparent.png" alt="定途桌面端 Logo" width="88" />

# 定途桌面端 Dingtu Desktop `v0.3.4`（开源学习交流版）

<img src="assets/launch-slogan-v1.png" alt="定途桌面工作台" width="480" />

<p>
  <img src="https://img.shields.io/badge/Version-0.3.4-2563EB?style=flat-square" alt="v0.3.4" />
  <img src="https://img.shields.io/badge/AI%20Agents-17%20Supported-9333EA?style=flat-square" alt="17 AI Agents" />
  <img src="https://img.shields.io/badge/Runtime-Electron%20%2B%20Node%2022-0F172A?style=flat-square" alt="Electron + Node 22" />
  <img src="https://img.shields.io/badge/Core-sing--box%201.14.2-059669?style=flat-square" alt="sing-box 1.14.2" />
</p>

[返回仓库首页](../README.md) · [官方完整版下载](https://dingtu.noyapi.cn/download)

</div>

---

> [!IMPORTANT]
> **开源学习交流版说明**：桌面端 `v0.3.4` 完整保留了定途 2.0 工作台的 **多账号无缝切换（四档账号智能排序 + OAuth 轮换 Refresh Token 双向快照同步 + Antigravity `2.39.0` 动态版本/UA 探测与 2560B CredMan 主动精简 + Claude Code 设备身份同步与遥测缓存清理）、17 款 AI 应用 5 大产品家族分组（`PRODUCT_FAMILIES`，新增 `opencode` / `opencode-desktop` 并拆分 `gemini-desktop` / `gemini-web` 保留 `kiro`）、`exit-binding-sync.mjs` 出口绑定核验与回执协议、`original-fs.mjs` 外部 ASAR 安全文件系统适配、`direct-http` unref Keep-Alive 与 `control-client` 流中断/429/52x 分类、`client-projection` 与 `relay-directory` 前向兼容校验、`assistant-data` `exitTaints` 污点投影、`safe-environment` Gemini Desktop v1.28.1+ 禁用参数守卫、`production-proxy` TCP 超时入口避让与去重、运营通知降噪（`local-tools`）、原生 AppModel 注册表与 LNK 解析器（消除常规运行时 PowerShell 调用）、`desktop-session-seeder.mjs`（Claude Desktop SQLite v10 Cookie 播种）、Claude Desktop 4.x/19.x MSIX 禁用启动参数过滤、`DingtuWinHelper` `0.3.4.0`（`selfPids`/`excludeTreePids` 分离、`QueryFullProcessImageNameW` 与 `accessDeniedCount`）、心跳 `pinnedExitAllocationIds` 固定出口支持、打包态 `app.asar` 崩溃帧与 `ERR_*` 遥测分类加固、渲染层 CSP 安全策略加固、智能账号接力推荐（`smart-account-relay`）与悬浮卡片一键接力、出口污点信号脱敏上报（`reportExitTaintSignal`）、宿主机拓扑探测 `proxyProbeFailed` 与强刷队列去重、ISP DPI 握手重置感知与 `avoidEntryHosts` 入口轮换、`:443 VLESS REALITY` 策略验证、拓扑抖动退避、Windows Defender 零误报预编译非提权辅助进程（`dingtu-win-helper.exe`）与一键每用户 NSIS/便携版双目标、双屏工作台概览与福利激励轮播（`marketingHub`）、应用多开（含 1:1 `boundAccountId` 实例独占绑定、`agent.ensure` 幂等复用、`PROFILE_ALIAS_CONFLICT` 校验、浮动实时配额小卡片 `floating-card` 与底栏居中防遮挡 Codex 胶囊、MSIX Tier-2 宿主机基础环境还原 `restoreHostMsixBaseEnv` 与非 VFS 作业目录净化、短路径/重扫自愈与应用启动路径自定义 `app-launch-paths`）、Codex 独立账密与用量统计解耦、Windows MSIX 启动助手（`msix-launch-helper`）、多出口调度（`exit-pool-scheduler` `17901..17916` 分流、三级应急兜底、延迟快速续约重试与账号主出口粘性持久化）、`502/503/504 SERVICE_UNAVAILABLE` 容错、删号网页容器彻底清退（`purgeSlot`）、实时剩余流量视图、站内消息中心与工单评价闭环、单进程原地无感续约、休眠唤醒重连、失效节点快速自愈与 45s 隧道心跳、Antigravity Verify 双层验证闭环、同应用统一去重、3 模式 JSON 导出与 Cockpit 导入、Cockpit 6 款工具额度解析对齐、挂钟自适应自动刷新、`afterPack` Electron Fuses 二进制加固（`apply-fuses`）、隔离 Chrome/Edge App 模式容器（原生 Google 登录）、OS 原生安全存储、2FA TOTP 与 AI 用量系统**，并保留 `127.0.0.1:17899` 及多出口回环基础代理联通；同时**已精确剥离「商业真沙箱隔离笼（`account-cage` / `macos-seatbelt-cage` / `wsl-cage-runtime` / `Geo-Lock`）、强代理 TUN（`strong_tun`）、Windows UAC 提权（`tun-privilege`）、双进程零停机中继（`loopback-relay`）以及环境指纹加强与防风控控件/模块（`anti-detect-fingerprint` / CDP 指纹注入 / 时区与字体掩码 / 环境指纹自检）」**。完整官方版请前往官网下载：**[https://dingtu.noyapi.cn/download](https://dingtu.noyapi.cn/download)**。

---

## 界面视觉与工作台能力

<table>
  <tr>
    <td align="center" width="50%">
      <img src="../docs/screenshots/desktop-overview.png" alt="定途桌面端 v0.3.4 基础代理接入总览与通道连接界面" width="100%" /><br/>
      <sub><b>接入总览：多账号 5h / Weekly 配额与基础代理联通状态</b></sub>
    </td>
    <td align="center" width="50%">
      <img src="../docs/screenshots/desktop-17-ai-plaza.png" alt="定途桌面端 v0.3.4 应用广场全收录 17 款 AI 工具" width="100%" /><br/>
      <sub><b>应用广场：17 款 AI 工作台统一接入 · 多账号切换 · 应用多开</b></sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="assets/app-logos/claude.png" width="32" alt="Claude" />&nbsp;&nbsp;
  <img src="assets/app-logos/openai.png" width="32" alt="OpenAI" />&nbsp;&nbsp;
  <img src="assets/app-logos/gemini.png" width="32" alt="Gemini" />&nbsp;&nbsp;
  <img src="assets/app-logos/grok.png" width="32" alt="Grok" />&nbsp;&nbsp;
  <img src="assets/app-logos/cursor.svg" width="32" alt="Cursor" />&nbsp;&nbsp;
  <img src="assets/app-logos/copilot.svg" width="32" alt="Copilot" />&nbsp;&nbsp;
  <img src="assets/app-logos/manus.svg" width="32" alt="Manus" />&nbsp;&nbsp;
  <img src="assets/app-logos/meta.svg" width="32" alt="Meta" />
</p>

---

## 桌面端核心能力详述

### 1. 多账号无缝切换与配额工作台

- **安全原子切换与防串号校准**：主进程 `workbench-accounts.mjs` 与 `local-account-importers.mjs` 在切号前自动备份现行配置目录，并校验账号元数据（如 Codex / Antigravity `authMeta`），异常时自动回滚自愈。
- **多种导入方式**：支持自动嗅探导入本机已登录 AI 应用/CLI 账号，支持 Token / Refresh Token 单条接入，支持批量 JSON 导入/导出（不含明文密码外泄）及企业加密接力池管理。
- **配额与辅助效率工具**：实时查询 **5h / Weekly** 配额条；支持分组、别名标签、定时唤醒（`wakeup-scheduler.mjs`）以及 RFC 6238 TOTP 二次验证令牌与迁移二维码导入。

<table>
  <tr>
    <td align="center" width="50%">
      <img src="../docs/screenshots/desktop-overview.png" alt="定途桌面端接入总览与多账号配额切换" width="100%" /><br/>
      <sub><b>接入总览：多账号 5h / Weekly 额度对比与一键切号</b></sub>
    </td>
    <td align="center" width="50%">
      <img src="../docs/screenshots/desktop-multi-account-instances.png" alt="定途多账号列表与多开标签页" width="100%" /><br/>
      <sub><b>多账号池：支持搜索、分组筛选、ULTRA/PRO 分级与多开协同</b></sub>
    </td>
  </tr>
</table>

### 2. 应用多开（CLI / IDE / 独立网页容器）

| 实例类型 | 隔离机制 | 多开体验 |
| --- | --- | --- |
| **命令行 AI Agent** (`claude-code`, `codex`, `gemini-cli`, `grok-cli`) | `safe-environment.mjs` + `agent-instance-host.mjs` 为不同别名注入独立 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `GEMINI_CLI_HOME` / `GROK_HOME` 与 `127.0.0.1:17899` 代理环境变量 | 多个终端/实例同时以不同账号并发运行 |
| **桌面 IDE 与应用** (`antigravity`, `cursor`, `windsurf`, `kiro`, `codex-desktop`, `claude-desktop`) | 主实例保留本机原生配置；副实例自动挂载按作用域隔离的独立 `--user-data-dir` 与进程句柄管理（含一键关闭旧进程防止配置文件锁死） | 多窗口独立登录、快速切号重启 |
| **网页工作台容器** (`metamuse`, `manus`, `chatgpt`, `claude`, `gemini-web`, `grok`, `copilot`) | `isolated-browser.mjs` 按设备作用域+应用+实例生成 `persist:dingtu-browser-<sha256>` 独立分区，隔离 Cookie/Storage 并阻断本机/局域网端口扫描 | 同一官网支持多账号并发在线且永久保持登录态 |

<p align="center">
  <img src="../docs/screenshots/desktop-dark-account.png" alt="定途深色模式应用多开与独立容器隔离视图" width="88%" /><br/>
  <sub><b>深色应用多开视图：安全容器 / 隔离 Chrome / 隔离 Edge 多实例并行隔离管理</b></sub>
</p>

### 3. 全收录 17 款 AI Agent 与应用清单

- **编程类（10 款）**：`antigravity`（Antigravity）、`codex`（Codex）、`codex-desktop`（Codex Desktop）、`copilot`（GitHub Copilot）、`windsurf`（Windsurf）、`kiro`（Kiro）、`cursor`（Cursor）、`grok-cli`（Grok CLI）、`claude-code`（Claude Code）、`gemini-cli`（Gemini CLI）
- **任务应用类（3 款）**：`claude-desktop`（Claude Desktop）、`metamuse`（Meta Muse）、`manus`（Manus）
- **通用对话网页容器（4 款）**：`chatgpt`（ChatGPT）、`claude`（Claude Web）、`gemini-web`（Gemini）、`grok`（Grok）

<p align="center">
  <img src="../docs/screenshots/desktop-17-ai-plaza.png" alt="定途应用广场全收录 17 款 AI Agent 与容器" width="90%" /><br/>
  <sub><b>应用广场实拍：17 款编程 / 任务 / 通用对话 AI 全收录</b></sub>
</p>

---

## 关于「提权与环境指纹 / 防风控控件与模块」的剥离与完整版对照

```mermaid
flowchart LR
    Renderer["工作台渲染层<br/>(app.js / index.html)"]
    Preload["沙箱 Preload<br/>(preload.cjs)"]
    IPC["IPC 白名单路由<br/>(desktop-ipc.mjs)"]
    Mode["两态模式控制器<br/>(safe_tunnel / own_network)"]
    ProxyCtrl["代理验签与 10m 续期<br/>(production-proxy.mjs)"]
    LocalProc["sing-box 守护进程<br/>(127.0.0.1:17899)"]
    Host["多账号 / 多开宿主<br/>(workbench-accounts / agent-instance-host / isolated-browser)"]

    Renderer --> Preload --> IPC
    IPC --> Mode
    IPC --> ProxyCtrl --> LocalProc
    IPC --> Host
    LocalProc -->|"HTTP / SOCKS5 基础代理"| Host
```

| 模块 / 控件 | 开源学习交流版处置 | 官网完整版专属加强能力（[dingtu.noyapi.cn/download](https://dingtu.noyapi.cn/download)） |
| --- | --- | --- |
| **提权与强代理 TUN 模块** (`tun-privilege.mjs` / `strong_tun` / `dingtu-tun0`) | **彻底删除**；移除 UAC 提权探测、`Verb RunAs` 重启弹窗、`proxy.elevation.status` / `proxy.tun.relaunchElevated` IPC | Windows UAC 受控提权建立 `dingtu-tun0` Wintun 虚拟网卡，实现内核级仅针对白名单 AI 进程的流控与 UDP/DNS 接管 |
| **零停机平滑热中继** (`loopback-relay.mjs`) | **彻底删除**；使用常规进程配置重载 | 前后端双 `sing-box` 分离架构，每 8m30s 租约轮换密钥时自动热切换到新后端，TUN 连接不断流 |
| **CDP 环境指纹引擎与防泄露锁** (`anti-detect-fingerprint.mjs`) | **彻底删除**；仅注入 Clean Chrome UA 与 `17899` 基础代理，不修改时区/语言/字体/WebRTC | 0ms CDP 注入实例种子绑定的 Canvas/WebGL/Audio/Screen/Client Hints 硬件指纹、CJK 字体屏蔽、自动对齐出口时区/语言/经纬度、WebRTC 禁用非代理 UDP 与 `--host-resolver-rules` 防 DNS 泄露 |
| **「环境指纹自检」UI 与 IPC** (`browser.fingerprintCheck`) | **已移除**；设置页与总览页展示「开源学习交流版（基础联通）」提示横幅 | 一键核验真实出口 IP、观测时区、语言、UA、Client Hints、字体掩码、`dingtu-tun0` 状态并出具诊断报告 |
| **第三方 Google OAuth 内置凭据** (`oauth-account-flow.mjs`) | **改为环境变量读取**：`DINGTU_ANTIGRAVITY_OAUTH_CLIENT_*` / `DINGTU_GEMINI_CLI_OAUTH_CLIENT_*` | 官网正式版内置完整可用凭据配置 |

<p align="center">
  <img src="../docs/screenshots/desktop-full-edition-hardening.png" alt="官网完整版强代理 TUN、Web 容器与环境指纹自检界面对比" width="88%" /><br/>
  <sub><b>完整版环境加强UI示意图：GitHub 开源版（及 Releases 开源便携版）已移除图中「强代理 TUN」「环境指纹与出口自检」控件，完整体验请赴 <a href="https://dingtu.noyapi.cn/download">官网下载</a></b></sub>
</p>

> 如需直接体验本开源版，可在 [GitHub Releases (`desktop-v0.3.4`)](https://github.com/guowei-3399/dingtu-client/releases/tag/desktop-v0.3.4) 获取由开源剥离源码编译的 Windows 一键每用户安装器 `dingtu-desktop-0.3.4-oss-win-x64-setup.exe` 与便携版 `dingtu-desktop-0.3.4-oss-win-x64-portable.exe`（附 `.sha256`）。

---

## 本地同步与单元测试

```bash
cd desktop

# 同步渲染层到 electron/ 并校验 Ed25519 公钥信任锚
node electron/sync-renderer.cjs
node electron/production-trust.mjs

# 运行全部 560 项单元测试（根套件 69 + Electron 主进程 478 + 原生存储 13）
node --test --test-concurrency=2 *.test.mjs
node --test --test-concurrency=2 electron/*.test.mjs
node --test --test-concurrency=1 native/*.test.mjs
```
