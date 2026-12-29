<div align="center">

<img src="desktop/assets/branding/dingtu-round-transparent.png" alt="Dingtu Logo" width="112" />

# Dingtu — Desktop, Android & Linux CLI Workbench (Open-Source Community Edition)

<img src="desktop/assets/launch-slogan-v1.png" alt="Dingtu Multi-Platform AI Workbench" width="560" />

<p>
  <img src="https://img.shields.io/badge/Desktop-v0.3.4-2563EB?style=for-the-badge&logo=electron&logoColor=white" alt="Desktop v0.3.4" />
  <img src="https://img.shields.io/badge/Android-v0.1.0-16A34A?style=for-the-badge&logo=android&logoColor=white" alt="Android v0.1.0" />
  <img src="https://img.shields.io/badge/Linux%20CLI-v0.1.0-0EA5E9?style=for-the-badge&logo=linux&logoColor=white" alt="Linux CLI v0.1.0" />
  <img src="https://img.shields.io/badge/AI%20Agents-17%20Supported-9333EA?style=for-the-badge" alt="17 AI Agents Supported" />
  <img src="https://img.shields.io/badge/sing--box-v1.14.2-0F172A?style=for-the-badge" alt="sing-box 1.14.2" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge" alt="MIT License" />
</p>

<p>
  <strong>Multi-account & isolated multi-instance workbench for 17 AI coding agents, IDEs, and web apps</strong><br/>
  Atomic Account Switching · Parallel Isolated Runners · OAuth2 PKCE + Ed25519 Verification · 5h & Weekly Quota Monitor
</p>

<p>
  <a href="./README.md">中文文档 (README)</a> ·
  <a href="#core-features">Core Features</a> ·
  <a href="#17-supported-ai-agents--applications">17 AI Tools</a> ·
  <a href="#open-source-boundary--stripped-modules">Open-Source Boundary</a> ·
  <a href="https://github.com/guowei-3399/dingtu-client/releases">Releases</a> ·
  <a href="https://dingtu.noyapi.cn/demo?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034">Live UI Demo</a> ·
  <a href="https://dingtu.noyapi.cn/download?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034"><strong>Full Official Edition</strong></a>
</p>

</div>

---

> [!IMPORTANT]
> **Open-Source Community Edition Notice:**
>
> 1. This repository publishes **Desktop `v0.3.4`**, **Android `v0.1.0`**, and **Linux Server CLI `v0.1.0`** under the **MIT License** for open-source learning, security auditing, and everyday multi-account isolation. It preserves the complete **Dingtu 2.0 multi-account switcher (with 4-tier account sort, OAuth rotated refresh-token snapshot sync, Antigravity `2.39.0` dynamic client version/UA detection with proactive 2560B CredMan compaction, and Claude Code device identity sync with telemetry cache cleanup), 5 official product families grouping for all 17 AI apps (`PRODUCT_FAMILIES`, integrating `opencode` / `opencode-desktop`, splitting `gemini-desktop` / `gemini-web`, and retaining `kiro`), `exit-binding-sync.mjs` binding review/receipt protocol, `original-fs.mjs` external-ASAR safe fs adapter, `direct-http` unref Keep-Alive & `control-client` stream/429/52x error classification, forward-compatible `client-projection` & `relay-directory` validation, `assistant-data` `exitTaints` projection, `safe-environment` Gemini Desktop v1.28.1+ forbidden CLI switch guard, `production-proxy` TCP timeout entry avoidance & dedup, operational notification denoising (`local-tools`), native AppModel registry & LNK parser (eliminating routine runtime PowerShell calls), `desktop-session-seeder.mjs` (Claude Desktop SQLite v10 cookie seeding), Claude Desktop 4.x/19.x MSIX forbidden CLI switch filtering, `DingtuWinHelper` `0.3.4.0` (`selfPids` vs `excludeTreePids` split, `QueryFullProcessImageNameW` & `accessDeniedCount`), `pinnedExitAllocationIds` heartbeat support, enriched `app.asar` crash frame & `ERR_*` telemetry classification, 1:1 `boundAccountId` exclusive instance binding, sanitized exit taint reporting (`reportExitTaintSignal`), host topology probe `proxyProbeFailed` & force-probe queue dedup, MSIX Tier-2 host base env restoration (`restoreHostMsixBaseEnv`), renderer CSP hardening, smart account relay recommendations (`smart-account-relay`) & floating-card one-click relay switching, ISP DPI handshake-reset awareness & `avoidEntryHosts` rotation, `:443 VLESS REALITY` policy validation, topology renew backoff, Defender-clean `dingtu-win-helper.exe` & one-click NSIS/portable targets, dual-slide cockpit rewards carousel (`marketingHub`), floating live quota cards (`floating-card`) & bottom-bar centered Codex capsule, MSIX non-VFS job dir & env sanitization, custom app launch paths (`app-launch-paths`), parallel multi-instance isolation, multi-exit scheduler (`exit-pool-scheduler` `17901..17916` with 3-tier failover, deferred fast-renew & sticky exit binding), thorough web container slot purge (`purgeSlot`), `502/503/504 SERVICE_UNAVAILABLE` handling, live remaining traffic view, customer message center & ticket close ratings, isolated Chrome/Edge App-mode container engine, PKCE / RFC 8628 device-code auth, Ed25519 envelope verification, headless `agy` / `rotate` / `topup` / `renew`, and basic connectivity (`127.0.0.1:17899` on desktop & Linux CLI / basic `VpnService` on Android)**.
> 2. To maintain a clean open-source boundary, **all OS privilege-elevation, commercial sandbox-cage, and browser anti-detect/hardening modules are intentionally stripped**—including `account-cage` (JobObject / NTFS hardlink / WFP firewall / `Geo-Lock`), `macos-seatbelt-cage`, `wsl-cage-runtime`, Windows `strong_tun` (`dingtu-tun0`) UAC elevation (`tun-privilege`), zero-downtime dual-process relay (`loopback-relay`), CDP 0ms hardware fingerprint / Client Hints / CJK font masking (`anti-detect-fingerprint`), timezone/language/WebRTC/DNS leak overrides, the `browser.fingerprintCheck` diagnostic dialog, Android `strict_route`, QUIC rejection rules, and timezone/DoH leak-audit modules, as well as Linux CLI `strong_tun` (`dingtu-tun0` / `CAP_NET_ADMIN`) and `--tz-sync`.
> 3. **Looking for out-of-the-box per-process strong TUN and full browser fingerprint hardening? Download the official full edition at [https://dingtu.noyapi.cn/download](https://dingtu.noyapi.cn/download?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034).**

---

## Visual Preview (Desktop & Android)

<table>
  <tr>
    <td align="center" width="40%">
      <img src="docs/screenshots/desktop-overview.png" alt="Dingtu Desktop v0.3.4 overview and account quota view" width="100%" /><br/>
      <sub><b>Desktop v0.3.4 · Connectivity Overview & Multi-Account Quotas</b></sub>
    </td>
    <td align="center" width="40%">
      <img src="docs/screenshots/desktop-17-ai-plaza.png" alt="Dingtu Desktop v0.3.4 17 AI tools plaza" width="100%" /><br/>
      <sub><b>Desktop v0.3.4 · 17 AI Agents Plaza & Multi-Instance Launcher</b></sub>
    </td>
    <td align="center" width="20%">
      <img src="docs/screenshots/android-phone-connect-dark.png" alt="Dingtu Android v0.1.0 Jetpack Compose UI" width="140" /><br/>
      <sub><b>Android v0.1.0 · Native Compose & Per-App Routing</b></sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="desktop/assets/app-logos/claude.png" width="36" alt="Claude" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/openai.png" width="36" alt="OpenAI / Codex" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/gemini.png" width="36" alt="Gemini" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/grok.png" width="36" alt="Grok" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/cursor.svg" width="36" alt="Cursor" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/copilot.svg" width="36" alt="GitHub Copilot" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/manus.svg" width="36" alt="Manus" />&nbsp;&nbsp;&nbsp;
  <img src="desktop/assets/app-logos/meta.svg" width="36" alt="Meta Muse" />
</p>

---

## Core Features

### 1. Atomic Account Switching & Quota Visibility

- **Pre-Switch Snapshot & Self-Healing Verification**: Inside the Electron main process (`workbench-accounts.mjs` / `local-account-importers.mjs`), Dingtu backs up active credentials before every switch, writes atomically, and performs read-back identity checks (e.g., Codex / Antigravity `authMeta` validation) to prevent cross-account corruption.
- **OS-Native Secret Storage**: Supports one-click local account scan, OAuth login, Token / Refresh Token import, and JSON batch import/export. Secrets are persisted strictly in OS-native vaults (**Windows Credential Manager / macOS Keychain / Linux Secret Service / Android Keystore**) and never exposed in plaintext to the renderer layer.
- **5h & Weekly Quota Dashboard + Scheduled Wake-ups**:
  - Tracks live **5-hour rolling window quotas (5h Quota)** and **Weekly Quotas** side by side without fabricating percentages.
  - Built-in account aliases/grouping, **`wakeup-scheduler`** automated jobs, and local encrypted **RFC 6238 2FA TOTP** code generation (with migration QR scan support).
  - Privacy-sanitized session token usage analytics and ticket workflow integration.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-overview.png" alt="Dingtu multi-account 5h and weekly quota dashboard" width="100%" /><br/>
      <sub><b>Overview: Side-by-side 5h / Weekly Quotas & One-Click Switching</b></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-multi-account-instances.png" alt="Dingtu account pool grouping and multi-instance launcher" width="100%" /><br/>
      <sub><b>Account Pool: Labels, Groups, Tier Badges & Multi-Instance Launch</b></sub>
    </td>
  </tr>
</table>

### 2. Three-Layer Multi-Instance Physical Isolation

- **CLI Agents (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `GROK_HOME`, `XDG_CONFIG_HOME`)**: `safe-environment.mjs` and `agent-instance-host.mjs` inject isolated config roots per instance slot so parallel CLI agents never overwrite shared auth files or local JSONL logs.
- **Desktop IDEs (Main + Secondary Profiles)**: Keeps your primary IDE profile intact while launching secondary instances with device-scoped `--user-data-dir` directories.
- **Web AI Containers (`persist:dingtu-browser-<hash>`)**: `isolated-browser.mjs` creates SHA-256 scoped Chromium session partitions (or isolated Chrome/Edge App-mode windows) so Cookies, IndexedDB, and localStorage stay completely separated across multiple logged-in accounts.

<p align="center">
  <img src="docs/screenshots/desktop-dark-account.png" alt="Dark mode multi-instance containers in Dingtu" width="88%" /><br/>
  <sub><b>Dark Mode Multi-Instance Workbench: Isolated Containers, Isolated Chrome/Edge & Account Diagnostics</b></sub>
</p>

### 3. 17 Supported AI Agents & Applications

| Category | `appId` | Application | Integration & Isolation Capabilities |
| --- | --- | --- | --- |
| **Coding IDEs & CLIs (10)** | `antigravity` | **Antigravity** | Desktop launch + local credential import/switch + quota tracking + multi-instance |
| | `codex` | **Codex CLI** | Scoped `CODEX_HOME` multi-instance + OAuth/Token import + quota monitor + local JSONL stats |
| | `codex-desktop` | **Codex Desktop** | Desktop launch & unified process lifecycle control |
| | `copilot` | **GitHub Copilot** | GitHub Device Flow auth + live quota sync |
| | `windsurf` | **Windsurf** | Isolated `--user-data-dir` multi-instance + proxy integration |
| | `kiro` | **Kiro** | Desktop launch + token import/refresh + multi-instance |
| | `cursor` | **Cursor** | Isolated multi-instance + local SQLite/credential switching + quota check |
| | `grok-cli` | **Grok CLI** | Scoped `GROK_HOME` multi-instance + proxy env injection |
| | `claude-code` | **Claude Code** | Scoped `CLAUDE_CONFIG_DIR` multi-instance + quota sync + session token stats |
| | `gemini-cli` | **Gemini CLI** | Scoped `GEMINI_CLI_HOME` multi-instance + OAuth & quota monitor |
| **Tasks & Desktop Apps (3)** | `claude-desktop` | **Claude Desktop** | Local desktop launch & controlled proxy routing |
| | `metamuse` | **Meta Muse** | Isolated `muse.ai` app shell instances + session capture |
| | `manus` | **Manus** | Isolated `manus.im` app shell instances + persistent sessions |
| **Web Chat Containers (4)** | `chatgpt` | **ChatGPT** | Multi-account `chatgpt.com` containers with isolated persistent storage |
| | `claude` | **Claude Web** | Multi-account `claude.ai` containers with isolated persistent storage |
| | `gemini-web` | **Gemini** | Multi-account `gemini.google.com` parallel containers |
| | `grok` | **Grok** | Multi-account `grok.com` parallel containers |

> **Android Companion (`v0.1.0`)**: Native Kotlin + Jetpack Compose app backed by `sing-box 1.14.2` `libbox.aar` and Android `VpnService`, supporting per-app routing and 7/30/90-day sanitized AI usage & ticket tracking.

<p align="center">
  <img src="docs/screenshots/desktop-17-ai-plaza.png" alt="17 AI tools plaza in Dingtu Desktop" width="90%" /><br/>
  <sub><b>17 AI Tools Plaza: One-Click Local Scan, Account Import & Sidebar Pinning</b></sub>
</p>

### 4. Android Native UI Preview (`v0.1.0`)

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/screenshots/android-phone-connect-dark.png" alt="Android Dark Connect UI" width="100%" /><br/>
      <sub><b>Dark Mode Home</b></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/android-phone-connect-light.png" alt="Android Light Connect UI" width="100%" /><br/>
      <sub><b>Light Mode Home</b></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/android-per-app-routing.png" alt="Android Per-App Routing" width="100%" /><br/>
      <sub><b>Per-App Split Routing</b></sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/android-usage-tickets.png" alt="Android Usage and Tickets" width="100%" /><br/>
      <sub><b>AI Usage & Support Tickets</b></sub>
    </td>
  </tr>
</table>

---

## Open-Source Boundary & Stripped Modules

| Capability | Open-Source Edition (GitHub `MIT`) | Full Official Edition ([dingtu.noyapi.cn/download](https://dingtu.noyapi.cn/download?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034)) |
| --- | --- | --- |
| **OAuth2 PKCE + Ed25519 Verification & 10m Lease Renewal** | Included (`0.3.4` `exit-binding-sync.mjs`, `original-fs.mjs`, `direct-http` unref Keep-Alive, `control-client` stream/429/52x classification, `client-projection`/`relay-directory` forward-compat, `production-proxy` TCP timeout entry avoidance & `DingtuWinHelper` `0.3.4.0`) | Included |
| **17 AI Tools, Atomic Switching, 5h/Weekly Quotas & Local TOTP** | Included (`0.3.4` `opencode`/`opencode-desktop` + `gemini-desktop`/`gemini-web` split + `kiro` in 5 `PRODUCT_FAMILIES`, `assistant-data` `exitTaints`, Gemini Desktop v1.28.1+ switch guard & Antigravity 2560B CredMan compaction) | Included |
| **Customer Message Center, Priority Banners & Ticket Ratings** | Included (v1.33/v1.34 inbox, revocation card & 45s heartbeat) | Included |
| **CLI / IDE / Web Partition Multi-Instance Isolation** | Included (Win/macOS CLI launch, `purgeSlot` web container purge, Codex token dedup & `agent.ensure` alias guard) | Included + OS/Browser Hardening |
| **Desktop Network Modes** | `safe_tunnel` (`127.0.0.1:17899`) & `own_network` | Adds **`strong_tun`** per-process TUN routing |
| **Windows UAC Elevation & `dingtu-tun0` Zero-Downtime Relay** | Intentionally stripped (runs unprivileged) | Built-in (`tun-privilege` + `loopback-relay`) |
| **CDP 0ms Fingerprint, Timezone/DNS/WebRTC Leak Locks** | Intentionally stripped | Built-in + one-click Environment Self-Check |
| **Android `VpnService` + `libbox.aar`** | Basic per-app / global TUN + basic check | Adds `strict_route`, QUIC reject & TZ/DoH audit |
| **Linux Server CLI (`linux-cli/`)** | Pure Go single binary (`safe_tunnel` `127.0.0.1:17899`, `rotate`, `topup`/`renew`) | Adds `strong_tun` + seamless relay |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Desktop["Desktop v0.3.4 (Electron)"]
        DUI["Workbench UI<br/>(Accounts / 17 AI / Multi-Instance)"]
        DIPC["Restricted IPC<br/>(desktop-ipc)"]
        DPXY["Ed25519 Verify & Lease<br/>(10m monotonic renewal)"]
        DSB["sing-box v1.14.2<br/>127.0.0.1:17899"]
        DAPP["17 AI Agents & Isolated Containers"]
        DUI --> DIPC --> DPXY --> DSB
        DSB -->|"Basic Proxy / Isolated Dirs"| DAPP
    end

    subgraph Android["Android v0.1.0 (Kotlin + Compose)"]
        AUI["Jetpack Compose UI<br/>(Connect / Split / Usage)"]
        ALE["TunnelLeaseEngine<br/>(CLOCK_BOOTTIME)"]
        AVPN["DingtuVpnService<br/>(Per-App / Global)"]
        ALIB["libbox.aar<br/>(sing-box 1.14.2)"]
        AUI --> ALE --> AVPN --> ALIB
    end

    CP["Control Plane API<br/>PKCE + Device Handles"]
    DP["Signing Plane<br/>Ed25519 Config Envelope"]

    DPXY <-->|"HTTPS + Bearer"| CP
    ALE <-->|"HTTPS + Bearer"| CP
    DPXY <-->|"Handle Redeem"| DP
    ALE <-->|"Handle Redeem"| DP
```

---

## Quick Start & Unit Tests

### Prebuilt Open-Source Binaries
Download the open-source builds directly from [GitHub Releases](https://github.com/guowei-3399/dingtu-client/releases) (includes `.sha256` checksums).

### Desktop (`desktop/`, Node.js 22+)

```bash
cd desktop
node electron/sync-renderer.cjs
node electron/production-trust.mjs

# Run all 560 desktop unit tests
node --test --test-concurrency=2 *.test.mjs
node --test --test-concurrency=2 electron/*.test.mjs
node --test --test-concurrency=1 native/*.test.mjs
```

To launch the Electron app from source:

```bash
cd desktop/electron
npm install
npm start
```

> **Third-party OAuth env vars**: For local OAuth testing, configure `DINGTU_ANTIGRAVITY_OAUTH_CLIENT_ID` / `DINGTU_ANTIGRAVITY_OAUTH_CLIENT_SECRET` and `DINGTU_GEMINI_CLI_OAUTH_CLIENT_ID` / `DINGTU_GEMINI_CLI_OAUTH_CLIENT_SECRET`.

### Android (`android/`, JDK 17+ & Android SDK)

```powershell
cd android
.\gradlew.bat testDebugUnitTest --no-daemon
.\gradlew.bat assembleDebug --no-daemon
```

### Linux Server CLI (`linux-cli/`, Go 1.24+)

```bash
cd linux-cli
go vet ./...
go test -v ./...

# Cross-compile static single binary (amd64 / arm64)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w -X main.version=0.1.0-oss" -o dingtu ./cmd/dingtu
```

> **Third-party OAuth env vars for `dingtu agy` / `dingtu rotate`**: Set `DINGTU_AGY_OAUTH_CLIENT_ID` and `DINGTU_AGY_OAUTH_CLIENT_SECRET` before exchanging Google OAuth tokens.

---

## License & Official Full Edition

- **License**: [MIT License](./LICENSE)
- **Interactive Web Demo (No Login)**: [https://dingtu.noyapi.cn/demo](https://dingtu.noyapi.cn/demo?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034)
- **Official Full Edition Download**: [https://dingtu.noyapi.cn/download](https://dingtu.noyapi.cn/download?utm_source=github&utm_medium=readme_en&utm_campaign=oss_v034)
