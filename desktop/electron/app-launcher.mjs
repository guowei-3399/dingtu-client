import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { spawn as defaultSpawn, execFile as defaultExecFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { originalFs } from './original-fs.mjs';

const {
  existsSync: defaultExists,
  lstatSync: defaultLstat,
  mkdirSync: defaultMkdir,
  readFileSync: defaultReadFile,
  readdirSync: defaultReadDir,
  renameSync: defaultRename,
  unlinkSync: defaultUnlink,
  writeFileSync: defaultWriteFile,
} = originalFs;
import { LOCAL_PROXY, isAllowedDingtuProxyUrl } from './runtime-contract.mjs';
import { FORBIDDEN_DETECTED_SHELL_EXES, isForbiddenDetectedShellPath } from './app-launch-paths.mjs';
import { MSIX_FORBIDDEN_CAGE_ENV_KEYS, getDefaultMsixJobDir, stripForbiddenMsixEnv, writeMsixLaunchJob } from './msix-launch-helper.mjs';
import {
  OWN_NETWORK_PROXY_ENV_KEYS,
  SAFE_LAUNCH_AUGMENTATION_ENV_KEYS,
  isClaudeDesktopForbiddenCliSwitch,
  isDingtuProxyEnvValue,
  isGeminiDesktopForbiddenCliSwitch,
} from './safe-environment.mjs';

const allowedEnv = new Set([
  'HTTP_PROXY', 'http_proxy',
  'HTTPS_PROXY', 'https_proxy',
  'ALL_PROXY', 'all_proxy',
  'NO_PROXY', 'no_proxy',
  'WS_PROXY', 'WSS_PROXY',
  'NODE_USE_ENV_PROXY',
]);
// Keep the child usable on all three desktop platforms without inheriting
// arbitrary application credentials or code-injection variables from Noya.
const safeBaseEnv = new Set([
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'PROGRAMDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'ComSpec', 'OS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432', 'NUMBER_OF_PROCESSORS', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TERM', 'SHELL', 'USER', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'SYSTEMDRIVE', 'SystemDrive',
  'ALLUSERSPROFILE', 'PUBLIC', 'SESSIONNAME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'CODEX_HOME', 'NO_COLOR', 'CI', 'TERM_PROGRAM',
]);
const safeBaseEnvUpper = new Set(Array.from(safeBaseEnv, k => k.toUpperCase()));
const safeAugmentationEnvKeys = new Set(SAFE_LAUNCH_AUGMENTATION_ENV_KEYS);
const token = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const AUMID_PATTERN = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const DEFAULT_CODEX_AUMID = 'OpenAI.Codex_2p2nqsd0c76g0!App';

const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const throwFail = (code, message) => {
  throw fail(code, message);
};

function placeholder(value) {
  if (value === '1' || value === 'NODE_USE_ENV_PROXY') return '1';
  const match = /^\{\{local\.([A-Za-z][A-Za-z0-9]*)\}\}$/.exec(value);
  if (!match) throwFail('TEMPLATE_INVALID', '应用环境变量模板无效。');
  const locals = {
    http: LOCAL_PROXY.http,
    https: LOCAL_PROXY.http,
    socks5: LOCAL_PROXY.socks5,
    host: LOCAL_PROXY.host,
    port: String(LOCAL_PROXY.port),
  };
  if (!(match[1] in locals)) throwFail('TEMPLATE_INVALID', '应用环境变量引用了未知本地值。');
  return locals[match[1]];
}

function resolveArg(value) {
  if (typeof value !== 'string') throwFail('TEMPLATE_INVALID', '应用启动参数无效。');
  const resolved = value.replace(/\{\{local\.([A-Za-z][A-Za-z0-9]*)\}\}/g, (_match, name) => placeholder(`{{local.${name}}}`));
  if (/[{}]/.test(resolved)) throwFail('TEMPLATE_INVALID', '应用启动参数包含未允许的占位符。');
  return resolved;
}

function validArg(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || /[\r\n\u0000]/.test(value)) return false;
  try { resolveArg(value); return true; } catch { return false; }
}

function pathLike(value) { return /^(?:[A-Za-z]:[\\/]|[\\/]{1,2})/.test(value); }
function shellLike(value) { return /^(?:sh|bash|zsh|fish|cmd|cmd\.exe|powershell|pwsh)(?:\s|$)/i.test(value); }

function validateApp(app) {
  if (!app || typeof app !== 'object' || Array.isArray(app) || !token.test(app.id) || !['verified', 'beta'].includes(app.platformStatus)) {
    throwFail('APP_NOT_READY', '应用尚未验证，不能启动。');
  }
  const template = app.template;
  if (!template || typeof template !== 'object') throwFail('TEMPLATE_INVALID', '应用启动模板无效。');
  if (['app-server', 'electron-profile'].includes(template.adapter)) {
    throwFail('APP_ADAPTER_UNSUPPORTED', '该应用适配器尚未交付。');
  }
  if (!['env-launch', 'electron-launch'].includes(template.adapter)
    || template.status !== app.platformStatus
    || !template.launch
    || template.launch.kind !== 'exec'
    || !Array.isArray(template.launch.argv)
    || !template.launch.argv.length) {
    throwFail('TEMPLATE_INVALID', '应用启动模板无效。');
  }
  if (!template.launch.argv.every(validArg) || shellLike(template.launch.argv[0])) {
    throwFail('TEMPLATE_INVALID', '应用启动参数无效。');
  }
  const env = template.launch.env;
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.keys(env).some(key => !allowedEnv.has(key))) {
    throwFail('TEMPLATE_INVALID', '应用环境变量白名单无效。');
  }
  return { template, argv: template.launch.argv.map(resolveArg), env };
}

function resolveEnvironment(templateEnv, base = {}, { platform: targetPlatform = process.platform } = {}) {
  const output = {};
  const isWin = targetPlatform === 'win32';
  for (const [key, value] of Object.entries(base || {})) {
    const allowed = isWin ? safeBaseEnvUpper.has(String(key).toUpperCase()) : safeBaseEnv.has(key);
    if (allowed && typeof value === 'string' && !/[\r\n\u0000]/.test(value)) output[key] = value;
  }
  for (const [key, value] of Object.entries(templateEnv)) output[key] = placeholder(value);
  return output;
}

/**
 * Restores Windows shell/profile host environment variables (`USERPROFILE`, `HOME`,
 * `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `TMPDIR`, `USERNAME`, `USER`,
 * `COMPUTERNAME`, `HOSTNAME`) from real `hostEnv` for direct AppExecutionAlias
 * (Tier 2) launches so `ShellExecuteEx` browser handoffs find the host user
 * profile without ever reinstating cage path overrides or `KEYCHAIN_PATH`.
 */
export function restoreHostMsixBaseEnv(safeMsixEnv = {}, hostEnv = {}) {
  const out = {};
  if (safeMsixEnv && typeof safeMsixEnv === 'object' && !Array.isArray(safeMsixEnv)) {
    for (const [k, v] of Object.entries(safeMsixEnv)) {
      if (typeof k !== 'string' || !k || typeof v !== 'string') continue;
      if (MSIX_FORBIDDEN_CAGE_ENV_KEYS.has(k.toUpperCase())) continue;
      out[k] = v;
    }
  }
  if (hostEnv && typeof hostEnv === 'object' && !Array.isArray(hostEnv)) {
    for (const [rawKey, rawVal] of Object.entries(hostEnv)) {
      if (typeof rawKey !== 'string' || !rawKey) continue;
      const upperKey = rawKey.toUpperCase();
      if (upperKey === 'KEYCHAIN_PATH' || !MSIX_FORBIDDEN_CAGE_ENV_KEYS.has(upperKey)) continue;
      if (typeof rawVal !== 'string' || !rawVal || /[\r\n\u0000]/.test(rawVal)) continue;
      out[upperKey] = rawVal;
    }
  }
  return out;
}

function pushLocalAndDriveFallback(candidates, baseDir, ...segments) {
  if (!baseDir || typeof baseDir !== 'string') return;
  candidates.push(path.win32.join(baseDir, ...segments));
  if (/^[D-Zd-z]:[\\/]Users[\\/]/i.test(baseDir)) {
    candidates.push(path.win32.join(`C:${baseDir.slice(2)}`, ...segments));
  }
}

function collectPackageManagerCliCandidates(candidates, cliNames, baseEnv = {}) {
  const npmBin = baseEnv.APPDATA && path.win32.join(baseEnv.APPDATA, 'npm');
  const pnpmHomes = [
    baseEnv.PNPM_HOME,
    baseEnv.LOCALAPPDATA && path.win32.join(baseEnv.LOCALAPPDATA, 'pnpm'),
  ].filter(Boolean);
  const bunBins = [
    baseEnv.BUN_INSTALL && path.win32.join(baseEnv.BUN_INSTALL, 'bin'),
    baseEnv.USERPROFILE && path.win32.join(baseEnv.USERPROFILE, '.bun', 'bin'),
  ].filter(Boolean);
  const voltaBins = [
    baseEnv.VOLTA_HOME && path.win32.join(baseEnv.VOLTA_HOME, 'bin'),
    baseEnv.USERPROFILE && path.win32.join(baseEnv.USERPROFILE, '.volta', 'bin'),
  ].filter(Boolean);
  const nodeMgrDirs = [baseEnv.NVM_SYMLINK, baseEnv.FNM_MULTISHELL_PATH].filter(Boolean);

  for (const exeName of cliNames) {
    if (baseEnv.USERPROFILE) pushLocalAndDriveFallback(candidates, baseEnv.USERPROFILE, '.local', 'bin', exeName);
    if (npmBin) candidates.push(path.win32.join(npmBin, exeName));
    for (const dir of [...pnpmHomes, ...bunBins, ...voltaBins, ...nodeMgrDirs]) {
      candidates.push(path.win32.join(dir, exeName));
    }
  }
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function windowsStandardPaths(name, baseEnv = {}, appId = '', extraContext = {}) {
  const localAppData = baseEnv.LOCALAPPDATA;
  const programFiles = baseEnv.ProgramFiles;
  const programFilesX86 = baseEnv['ProgramFiles(x86)'];
  const candidates = [];
  const pushLocal = (...segments) => pushLocalAndDriveFallback(candidates, localAppData, ...segments);
  const pushProg = (...segments) => {
    if (programFiles && typeof programFiles === 'string') candidates.push(path.win32.join(programFiles, ...segments));
    if (programFilesX86 && typeof programFilesX86 === 'string') candidates.push(path.win32.join(programFilesX86, ...segments));
  };

  const lower = String(name || '').toLowerCase();
  const isCodexDesktop = appId === 'codex-desktop' || (appId !== 'codex-cli' && lower === 'codex-desktop.exe');
  const isCodexCli = appId === 'codex-cli' || (!isCodexDesktop && (lower === 'codex.cmd' || lower === 'codex'));
  const isClaudeDesktop = appId === 'claude-desktop' || (appId !== 'claude-code' && lower === 'claude-desktop.exe');
  const isClaudeCode = appId === 'claude-code' || (!isClaudeDesktop && (lower === 'claude.exe' || lower === 'claude.cmd'));
  const isOpenCodeDesktop = appId === 'opencode-desktop' || (appId !== 'opencode' && lower === 'opencode-desktop.exe');
  const isOpenCodeCli = appId === 'opencode' || (!isOpenCodeDesktop && (lower === 'opencode.exe' || lower === 'opencode.cmd' || lower === 'opencode'));
  const isGeminiDesktop = appId === 'gemini-desktop' || (appId !== 'gemini-cli' && lower === 'gemini-desktop.exe');
  const isGeminiCli = appId === 'gemini-cli' || (!isGeminiDesktop && (lower === 'gemini.cmd' || lower === 'gemini' || lower === 'gemini.exe'));

  if (lower === 'cursor.exe' || lower === 'cursor') {
    pushLocal('Programs', 'cursor', 'Cursor.exe');
    pushLocal('Programs', 'Cursor', 'Cursor.exe');
    pushProg('cursor', 'Cursor.exe');
    pushProg('Cursor', 'Cursor.exe');
  } else if (lower === 'antigravity.exe' || lower === 'antigravity') {
    pushLocal('Programs', 'Antigravity', 'Antigravity.exe');
    pushLocal('Programs', 'antigravity', 'Antigravity.exe');
    pushLocal('Programs', 'Antigravity IDE', 'Antigravity IDE.exe');
    pushLocal('Programs', 'Antigravity IDE', 'Antigravity.exe');
    pushProg('Antigravity', 'Antigravity.exe');
  } else if (lower === 'agy.exe' || lower === 'agy.cmd' || lower === 'agy') {
    pushLocal('agy', 'bin', 'agy.exe');
    pushLocal('agy', 'bin', 'agy.cmd');
    pushLocal('Programs', 'Antigravity', 'bin', 'agy.cmd');
    pushLocal('Programs', 'Antigravity', 'bin', 'agy.exe');
    pushLocal('Programs', 'antigravity', 'bin', 'agy.cmd');
    pushLocal('Programs', 'Antigravity IDE', 'bin', 'agy.cmd');
    if (extraContext.antigravityDir) {
      candidates.push(
        path.win32.join(extraContext.antigravityDir, 'bin', 'agy.cmd'),
        path.win32.join(extraContext.antigravityDir, 'bin', 'agy.exe'),
        path.win32.join(extraContext.antigravityDir, 'resources', 'app', 'bin', 'agy.cmd'),
      );
    }
    collectPackageManagerCliCandidates(candidates, ['agy.exe', 'agy.cmd'], baseEnv);
  } else if (lower === 'windsurf.exe' || lower === 'windsurf') {
    pushLocal('Programs', 'Windsurf', 'Windsurf.exe');
    pushProg('Windsurf', 'Windsurf.exe');
  } else if (lower === 'kiro.exe' || lower === 'kiro') {
    pushLocal('Programs', 'Kiro', 'Kiro.exe');
    pushProg('Kiro', 'Kiro.exe');
  } else if (lower === 'code.exe' || lower === 'code') {
    pushLocal('Programs', 'Microsoft VS Code', 'Code.exe');
    pushProg('Microsoft VS Code', 'Code.exe');
  } else if (isCodexDesktop || (!appId && lower === 'codex.exe')) {
    pushLocal('Programs', 'Codex', 'Codex.exe');
    pushProg('Codex', 'Codex.exe');
  } else if (isCodexCli) {
    collectPackageManagerCliCandidates(candidates, ['codex.cmd', 'codex.exe'], baseEnv);
  } else if (isGeminiDesktop) {
    pushLocal('Google', 'Gemini', 'Gemini.exe');
    pushLocal('Programs', 'Google', 'Gemini', 'Gemini.exe');
    pushLocal('Programs', 'Gemini', 'Gemini.exe');
    pushProg('Google', 'Gemini', 'Gemini.exe');
    pushProg('Gemini', 'Gemini.exe');
  } else if (isGeminiCli) {
    collectPackageManagerCliCandidates(candidates, ['gemini.cmd', 'gemini.exe'], baseEnv);
  } else if (lower === 'grok.cmd' || lower === 'grok' || lower === 'grok.exe') {
    collectPackageManagerCliCandidates(candidates, ['grok.cmd', 'grok.exe'], baseEnv);
  } else if (isClaudeCode) {
    // Strictly isolate Claude Code CLI from Claude Desktop GUI binaries.
    collectPackageManagerCliCandidates(candidates, ['claude.exe', 'claude.cmd'], baseEnv);
    pushLocal('Programs', 'claude', 'claude.exe');
  } else if (isClaudeDesktop) {
    pushLocal('AnthropicClaude', 'Claude.exe');
    pushLocal('Programs', 'Claude', 'Claude.exe');
    pushProg('Claude', 'Claude.exe');
  } else if (isOpenCodeDesktop) {
    pushLocal('Programs', 'OpenCode', 'OpenCode.exe');
    pushLocal('Programs', 'opencode', 'OpenCode.exe');
    pushLocal('OpenCode', 'OpenCode.exe');
    pushProg('OpenCode', 'OpenCode.exe');
  } else if (isOpenCodeCli) {
    const userProfile = typeof baseEnv.USERPROFILE === 'string' ? baseEnv.USERPROFILE.trim() : '';
    if (userProfile) {
      candidates.push(
        path.win32.join(userProfile, '.opencode', 'bin', 'opencode.exe'),
        path.win32.join(userProfile, '.opencode', 'bin', 'opencode.cmd'),
      );
    }
    collectPackageManagerCliCandidates(candidates, ['opencode.exe', 'opencode.cmd'], baseEnv);
    pushLocal('Programs', 'opencode', 'opencode.exe');
  }
  return dedupeStrings(candidates);
}

function posixStandardPaths(name, baseEnv = {}, extraContext = {}, appId = '') {
  const home = typeof baseEnv?.HOME === 'string' && baseEnv.HOME.trim()
    ? baseEnv.HOME.trim()
    : (baseEnv === process.env ? os.homedir() : '');
  const lower = String(name || '').toLowerCase();
  const baseName = lower.replace(/\.(?:exe|cmd|bat)$/, '');
  const candidates = [];
  if (appId === 'gemini-desktop' || (!appId && name === 'Gemini')) {
    candidates.push('/Applications/Gemini.app/Contents/MacOS/Gemini');
    if (home) {
      candidates.push(path.posix.join(home, 'Applications', 'Gemini.app', 'Contents/MacOS/Gemini'));
    }
    if (appId === 'gemini-desktop') {
      return dedupeStrings(candidates);
    }
  }
  if (baseName === 'agy') {
    if (extraContext.antigravityDir) {
      candidates.push(path.posix.join(extraContext.antigravityDir, 'Contents', 'Resources', 'app', 'bin', 'agy'));
    }
    candidates.push('/Applications/Antigravity.app/Contents/Resources/app/bin/agy');
  }
  if (lower === 'opencode-desktop' || name === 'OpenCode') {
    candidates.push('/Applications/OpenCode.app/Contents/MacOS/OpenCode');
    if (home) {
      candidates.push(path.posix.join(home, 'Applications', 'OpenCode.app', 'Contents', 'MacOS', 'OpenCode'));
    }
  }
  if (home) {
    if (baseName === 'opencode') {
      candidates.push(path.posix.join(home, '.opencode', 'bin', 'opencode'));
    }
    candidates.push(
      path.posix.join(home, '.local', 'bin', baseName),
      path.posix.join(home, '.npm-global', 'bin', baseName),
      path.posix.join(home, '.volta', 'bin', baseName),
      path.posix.join(home, '.bun', 'bin', baseName),
      path.posix.join(home, '.pnpm', 'bin', baseName),
      path.posix.join(home, '.nvm', 'current', 'bin', baseName),
    );
  }
  candidates.push(`/opt/homebrew/bin/${baseName}`, `/usr/local/bin/${baseName}`);
  return dedupeStrings(candidates);
}

function resolveInteractiveCwd(baseEnv, targetPlatform, existsFn) {
  const raw = targetPlatform === 'win32'
    ? (typeof baseEnv?.USERPROFILE === 'string' && baseEnv.USERPROFILE.trim()
      ? baseEnv.USERPROFILE.trim()
      : (baseEnv === process.env ? os.homedir() : ''))
    : (typeof baseEnv?.HOME === 'string' && baseEnv.HOME.trim()
      ? baseEnv.HOME.trim()
      : (baseEnv === process.env ? os.homedir() : ''));
  if (!raw || /[\r\n\u0000]/.test(raw)) return null;
  try {
    if (existsFn(raw)) return raw;
  } catch {}
  return null;
}

function posixSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

function filterWhereStdoutForApp(stdout, appId) {
  if (typeof stdout !== 'string' || !stdout.trim()) return '';
  const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const filtered = lines.filter(line => {
    if (isForbiddenDetectedShellPath(line)) {
      return false;
    }
    if (appId === 'claude-code') {
      if (/[\\/]AnthropicClaude[\\/]Claude\.exe$/i.test(line) || /[\\/]WindowsApps[\\/]Claude/i.test(line)) {
        return false;
      }
      if (/[\\/]claude-desktop\.exe$/i.test(line)) return false;
    } else if (appId === 'codex-cli') {
      if (/[\\/]WindowsApps[\\/]OpenAI\.Codex/i.test(line) || /[\\/]chatgpt-desktop\.exe$/i.test(line)) {
        return false;
      }
    } else if (appId === 'claude-desktop' || appId === 'codex-desktop' || appId === 'opencode-desktop' || appId === 'gemini-desktop') {
      if (/[\\/](?:\.local[\\/]bin|\.opencode[\\/]bin|npm|pnpm|bun|volta|\.cargo[\\/]bin|node_modules)[\\/]/i.test(line)) {
        return false;
      }
      if (/\.(?:cmd|bat|ps1)$/i.test(line)) {
        return false;
      }
      if (/[\\/]WindowsApps[\\/]/i.test(line)) {
        return false;
      }
    } else if (appId === 'gemini-cli') {
      if (/[\\/]Google[\\/]Gemini[\\/]/i.test(line)
        || /[\\/](?:GeminiAppLauncher|GeminiConnector|gemini-desktop)\.exe$/i.test(line)
        || /[\\/]Programs[\\/](?:Google[\\/])?Gemini[\\/]Gemini\.exe$/i.test(line)) {
        return false;
      }
    } else if (appId === 'opencode') {
      if (/[\\/]Programs[\\/]OpenCode[\\/]OpenCode\.exe$/i.test(line) || /[\\/]opencode-desktop\.exe$/i.test(line)) {
        return false;
      }
    }
    return true;
  });
  return filtered.join('\n');
}

export function pickBestWindowsExecutable(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const rank = p => {
    const lower = p.toLowerCase();
    if (lower.endsWith('.exe')) return 0;
    if (lower.endsWith('.cmd')) return 1;
    if (lower.endsWith('.bat')) return 2;
    return 3;
  };
  lines.sort((a, b) => rank(a) - rank(b));
  return lines[0];
}

const CODEX_NATIVE_TARGETS = Object.freeze({
  x64: Object.freeze({ pkgArch: 'x64', triple: 'x86_64-pc-windows-msvc' }),
  arm64: Object.freeze({ pkgArch: 'arm64', triple: 'aarch64-pc-windows-msvc' }),
});

/**
 * Resolves the bundled native Rust `codex.exe` binary alongside an npm `.cmd`/`.bat` wrapper on Windows
 * so Codex CLI launches directly without inheriting shell-script proxy or CODEX_HOME overrides.
 */
export function resolveNativeCodexCliFromWrapper(candidatePath, existsFn = defaultExists, arch = process.arch) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return candidatePath;
  const trimmed = candidatePath.trim();
  const base = path.win32.basename(trimmed).toLowerCase();
  if (base !== 'codex.cmd' && base !== 'codex.bat') return candidatePath;
  const target = CODEX_NATIVE_TARGETS[arch];
  if (!target || typeof existsFn !== 'function') return candidatePath;
  const dir = path.win32.dirname(trimmed);
  const nativeCandidates = [
    path.win32.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', `codex-win32-${target.pkgArch}`, 'vendor', target.triple, 'bin', 'codex.exe'),
    path.win32.join(dir, 'node_modules', '@openai', `codex-win32-${target.pkgArch}`, 'vendor', target.triple, 'bin', 'codex.exe'),
    path.win32.join(dir, 'node_modules', '@openai', 'codex', 'vendor', target.triple, 'bin', 'codex.exe'),
  ];
  for (const nativeExe of nativeCandidates) {
    try {
      if (existsFn(nativeExe)) return nativeExe;
    } catch {}
  }
  return candidatePath;
}

function parseGeminiSquirrelAppVersion(dirName) {
  const m = /^app-(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?$/i.exec(String(dirName || '').trim());
  if (!m) return null;
  return [m[1], m[2], m[3], m[4]]
    .filter(part => part !== undefined)
    .map(part => Number.parseInt(part, 10) || 0);
}

/**
 * Resolves a Windows Squirrel stub (`...\Google\Gemini\Gemini.exe`) to the newest sibling
 * `app-<semver>\Gemini.exe` real Electron/Chromium binary so `--user-data-dir` is honoured.
 */
export function resolveGeminiDesktopSquirrelExe(candidatePath, existsFn = defaultExists, readDirFn = defaultReadDir) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return candidatePath;
  const trimmed = candidatePath.trim();
  const base = path.win32.basename(trimmed).toLowerCase();
  if (base !== 'gemini.exe') return candidatePath;
  const parentDir = path.win32.dirname(trimmed);
  if (/^app-\d+/i.test(path.win32.basename(parentDir))) return candidatePath;
  if (typeof existsFn !== 'function' || typeof readDirFn !== 'function') return candidatePath;
  let entries;
  try {
    entries = readDirFn(parentDir, { withFileTypes: true });
  } catch {
    return candidatePath;
  }
  if (!Array.isArray(entries)) return candidatePath;
  const appDirs = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : (typeof entry?.name === 'string' ? entry.name : '');
    if (!name) continue;
    if (entry && typeof entry === 'object' && typeof entry.isDirectory === 'function' && !entry.isDirectory()) continue;
    const versionParts = parseGeminiSquirrelAppVersion(name);
    if (!versionParts) continue;
    appDirs.push({ name, versionParts });
  }
  appDirs.sort((a, b) => compareAppxVersionsDesc(a.versionParts, b.versionParts) || b.name.localeCompare(a.name));
  for (const item of appDirs) {
    const resolvedExe = path.win32.join(parentDir, item.name, 'Gemini.exe');
    try {
      if (existsFn(resolvedExe)) return resolvedExe;
    } catch {}
  }
  return candidatePath;
}

function cleanWindowsPathToken(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  const quoted = /^"([^"]+)"/.exec(s);
  if (quoted?.[1]) {
    s = quoted[1].trim();
  } else {
    const exeMatch = /^(.+?\.(?:exe|cmd|bat|com))(?:\s|,|$)/i.exec(s);
    if (exeMatch?.[1]) s = exeMatch[1].trim();
  }
  s = s.replace(/,\s*-?\d+\s*$/, '').replace(/^"(.*)"$/, '$1').trim();
  if (!s || /[\u0000\r\n]/.test(s)) return null;
  return s;
}

const SHLLINK_CLSID_BYTES = Buffer.from([
  0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
]);

function readLnkNullTerminatedAscii(buf, start, end) {
  if (start < 0 || start >= end) return '';
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString('latin1').trim();
}

function readLnkNullTerminatedUtf16Le(buf, start, end) {
  if (start < 0 || start + 1 >= end) return '';
  let stop = start;
  while (stop + 1 < end && (buf[stop] !== 0 || buf[stop + 1] !== 0)) {
    stop += 2;
  }
  return buf.subarray(start, stop).toString('utf16le').trim();
}

function joinWinLinkBaseAndSuffix(basePath, suffixPath) {
  const b = typeof basePath === 'string' ? basePath.trim() : '';
  const s = typeof suffixPath === 'string' ? suffixPath.trim() : '';
  if (!b) return '';
  if (!s) return b;
  const cleanB = b.replace(/[\\/]+$/, '');
  const cleanS = s.replace(/^[\\/]+/, '');
  return cleanS ? `${cleanB}\\${cleanS}` : b;
}

/**
 * Pure MS-SHLLINK (.lnk) binary parser returning the local executable/target path
 * without spawning PowerShell or COM WScript.Shell.
 */
export function parseWindowsLnkTargetPath(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 76) return null;
  try {
    const headerSize = buffer.readUInt32LE(0);
    if (headerSize !== 0x4c) return null;
    if (!buffer.subarray(4, 20).equals(SHLLINK_CLSID_BYTES)) return null;

    const linkFlags = buffer.readUInt32LE(20);
    let offset = 76;

    // Skip optional LinkTargetIDList (HasLinkTargetIDList = 0x01)
    if ((linkFlags & 0x01) !== 0) {
      if (offset + 2 > buffer.length) return null;
      const idListSize = buffer.readUInt16LE(offset);
      offset += 2 + idListSize;
      if (offset > buffer.length) return null;
    }

    // Parse LinkInfo (HasLinkInfo = 0x02): prefer Unicode offsets, fall back to ANSI
    if ((linkFlags & 0x02) !== 0 && offset + 28 <= buffer.length) {
      const linkInfoStart = offset;
      const linkInfoSize = buffer.readUInt32LE(linkInfoStart);
      const linkInfoHeaderSize = buffer.readUInt32LE(linkInfoStart + 4);
      const linkInfoEnd = linkInfoSize > 0 ? Math.min(buffer.length, linkInfoStart + linkInfoSize) : buffer.length;
      if (linkInfoSize >= 28 && linkInfoHeaderSize >= 28 && linkInfoStart + linkInfoHeaderSize <= linkInfoEnd) {
        if (linkInfoHeaderSize >= 36 && linkInfoStart + 36 <= linkInfoEnd) {
          const localBaseUnicodeOff = buffer.readUInt32LE(linkInfoStart + 28);
          const commonSuffixUnicodeOff = buffer.readUInt32LE(linkInfoStart + 32);
          if (localBaseUnicodeOff >= linkInfoHeaderSize && linkInfoStart + localBaseUnicodeOff < linkInfoEnd) {
            const baseUni = readLnkNullTerminatedUtf16Le(buffer, linkInfoStart + localBaseUnicodeOff, linkInfoEnd);
            const suffixUni = commonSuffixUnicodeOff >= linkInfoHeaderSize && linkInfoStart + commonSuffixUnicodeOff < linkInfoEnd
              ? readLnkNullTerminatedUtf16Le(buffer, linkInfoStart + commonSuffixUnicodeOff, linkInfoEnd)
              : '';
            const combinedUni = joinWinLinkBaseAndSuffix(baseUni, suffixUni);
            if (/^[A-Za-z]:\\/.test(combinedUni) && !/[\u0000\r\n]/.test(combinedUni)) {
              return cleanWindowsPathToken(combinedUni) || combinedUni;
            }
          }
        }
        const localBaseOff = buffer.readUInt32LE(linkInfoStart + 16);
        const commonSuffixOff = buffer.readUInt32LE(linkInfoStart + 24);
        if (localBaseOff >= linkInfoHeaderSize && linkInfoStart + localBaseOff < linkInfoEnd) {
          const baseAnsi = readLnkNullTerminatedAscii(buffer, linkInfoStart + localBaseOff, linkInfoEnd);
          const suffixAnsi = commonSuffixOff >= linkInfoHeaderSize && linkInfoStart + commonSuffixOff < linkInfoEnd
            ? readLnkNullTerminatedAscii(buffer, linkInfoStart + commonSuffixOff, linkInfoEnd)
            : '';
          const combinedAnsi = joinWinLinkBaseAndSuffix(baseAnsi, suffixAnsi);
          if (/^[A-Za-z]:\\/.test(combinedAnsi) && !/[\u0000\r\n]/.test(combinedAnsi)) {
            return cleanWindowsPathToken(combinedAnsi) || combinedAnsi;
          }
        }
      }
    }

    // Fallback scan for UTF-16LE / ASCII drive-letter `.exe` target paths in StringData or ExtraData blocks
    const exePathRe = /[A-Za-z]:\\[\x20-\x7e\u4e00-\u9fff]{2,260}?\.exe(?=\u0000|[\s"']|$)/gi;
    for (const slice of [buffer.subarray(76), buffer.subarray(77)]) {
      if (slice.length < 12) continue;
      const u16 = slice.toString('utf16le');
      const m16 = u16.match(exePathRe);
      if (m16) {
        for (const cand of m16) {
          const cleaned = cand.replace(/["<>|*?].*$/, '').trim();
          if (/^[A-Za-z]:\\.+?\.exe$/i.test(cleaned)) {
            return cleaned;
          }
        }
      }
    }
    const asciiText = buffer.subarray(76).toString('latin1');
    const mAscii = asciiText.match(exePathRe);
    if (mAscii) {
      for (const cand of mAscii) {
        const cleaned = cand.replace(/["<>|*?].*$/, '').trim();
        if (/^[A-Za-z]:\\.+?\.exe$/i.test(cleaned)) {
          return cleaned;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseAppxKeyLeafMeta(keyLeaf) {
  const cleanLeaf = String(keyLeaf || '').trim();
  const withVersion = /^([^_]+)_([0-9]+(?:\.[0-9]+){1,4})_[^_]*_[^_]*_([A-Za-z0-9]+)$/.exec(cleanLeaf);
  if (withVersion) {
    return {
      packageFamilyName: `${withVersion[1]}_${withVersion[3]}`,
      versionParts: withVersion[2].split('.').map(n => Number.parseInt(n, 10) || 0),
    };
  }
  const fallback = /^([^_]+)_.+__([A-Za-z0-9]+)$/.exec(cleanLeaf);
  if (fallback) {
    return {
      packageFamilyName: `${fallback[1]}_${fallback[2]}`,
      versionParts: [],
    };
  }
  return null;
}

function compareAppxVersionsDesc(aParts, bParts) {
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const a = aParts[i] || 0;
    const b = bParts[i] || 0;
    if (a !== b) return b - a;
  }
  return 0;
}

const REGISTRY_SEARCH_SPECS = Object.freeze({
  antigravity: Object.freeze({
    keywords: ['Antigravity'],
    exeNames: ['Antigravity.exe', 'Antigravity IDE.exe'],
    appPathExes: ['Antigravity.exe', 'antigravity.exe'],
    protocols: ['antigravity'],
  }),
  cursor: Object.freeze({
    keywords: ['Cursor'],
    exeNames: ['Cursor.exe'],
    appPathExes: ['Cursor.exe', 'cursor.exe'],
    protocols: ['cursor'],
  }),
  windsurf: Object.freeze({
    keywords: ['Windsurf'],
    exeNames: ['Windsurf.exe'],
    appPathExes: ['Windsurf.exe', 'windsurf.exe'],
    protocols: ['windsurf'],
  }),
  kiro: Object.freeze({
    keywords: ['Kiro'],
    exeNames: ['Kiro.exe'],
    appPathExes: ['Kiro.exe', 'kiro.exe'],
    protocols: ['kiro'],
  }),
  copilot: Object.freeze({
    keywords: ['Visual Studio Code'],
    exeNames: ['Code.exe'],
    appPathExes: ['Code.exe', 'code.exe'],
    protocols: ['vscode'],
  }),
  'claude-desktop': Object.freeze({
    keywords: ['Claude'],
    exeNames: ['Claude.exe'],
    appPathExes: ['Claude.exe'],
    protocols: ['claude'],
  }),
  'codex-desktop': Object.freeze({
    keywords: ['Codex'],
    exeNames: ['Codex.exe', 'ChatGPT.exe'],
    appPathExes: ['Codex.exe'],
    protocols: ['codex'],
  }),
  'opencode-desktop': Object.freeze({
    keywords: ['OpenCode'],
    exeNames: ['OpenCode.exe'],
    appPathExes: ['OpenCode.exe', 'opencode-desktop.exe'],
    protocols: ['opencode'],
  }),
  'gemini-desktop': Object.freeze({
    keywords: ['Gemini'],
    exeNames: ['Gemini.exe'],
    appPathExes: ['Gemini.exe', 'gemini-desktop.exe'],
    protocols: ['gemini'],
  }),
});

const MSIX_PACKAGE_SPECS = Object.freeze({
  'codex-desktop': Object.freeze({
    packageName: 'OpenAI.Codex',
    defaultFamilyPrefix: 'OpenAI.Codex_',
    defaultAppId: 'App',
    relExeCandidates: [['app', 'ChatGPT.exe'], ['app', 'Codex.exe'], ['Codex.exe']],
    aliasCandidates: ['chatgpt-desktop.exe', 'codex-desktop.exe'],
  }),
  'claude-desktop': Object.freeze({
    packageName: 'Claude',
    defaultFamilyPrefix: 'Claude_',
    defaultAppId: 'Claude',
    relExeCandidates: [['app', 'Claude.exe'], ['Claude.exe']],
    aliasCandidates: ['claude-desktop.exe'],
  }),
});

const AUX_APPX_EXE_RE = /(?:ssh-askpass|ssh-proxy|make-data-folder|extension-host|command-runner)/i;

/**
 * Extracts primary desktop <Application Id Executable> and <ExecutionAlias> from AppxManifest.xml.
 */
export function parseAppxManifestXml(xmlText, { packageFamilyName = '', installLocation = '' } = {}) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return null;
  const appRegex = /<Application\b([^>]*)>([\s\S]*?)<\/Application>|<Application\b([^>]*)\/>/gi;
  const entries = [];
  let match;
  while ((match = appRegex.exec(xmlText)) !== null) {
    const attrs = match[1] || match[3] || '';
    const inner = match[2] || '';
    const idMatch = /\bId\s*=\s*"([^"]+)"/i.exec(attrs);
    const exeMatch = /\bExecutable\s*=\s*"([^"]+)"/i.exec(attrs);
    const aliasMatch = /<(?:[A-Za-z0-9_]+:)?ExecutionAlias\b[^>]*\bAlias\s*=\s*"([^"]+)"/i.exec(inner);
    if (idMatch?.[1]) {
      entries.push({
        id: idMatch[1].trim(),
        executable: exeMatch?.[1]?.trim() || null,
        alias: aliasMatch?.[1]?.trim() || null,
      });
    }
  }
  if (!entries.length) return null;
  const primary = entries.find(e => e.executable && !AUX_APPX_EXE_RE.test(e.executable)) || entries[0];
  const aumid = packageFamilyName && AUMID_PATTERN.test(`${packageFamilyName}!${primary.id}`)
    ? `${packageFamilyName}!${primary.id}`
    : null;
  const fullExe = primary.executable && installLocation
    ? path.win32.join(installLocation, primary.executable.replace(/\//g, '\\'))
    : null;
  return {
    appId: primary.id,
    executableRel: primary.executable,
    executablePath: fullExe,
    executionAliasName: primary.alias,
    aumid,
  };
}

function deriveAumidFromWindowsAppsPath(exePath) {
  if (typeof exePath !== 'string' || !/[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(exePath)) return null;
  const match = /[\\/]WindowsApps[\\/]([^\\/]+)[\\/]/i.exec(exePath);
  if (!match?.[1]) return null;
  const pkgFullName = match[1];
  const famMatch = /^([^_]+)_.+__([A-Za-z0-9]+)$/.exec(pkgFullName);
  if (famMatch) {
    const candidate = `${famMatch[1]}_${famMatch[2]}!App`;
    if (AUMID_PATTERN.test(candidate)) return candidate;
  }
  if (/^OpenAI\.Codex/i.test(pkgFullName)) return DEFAULT_CODEX_AUMID;
  return null;
}

function buildSyntheticChild(pid, extra = {}) {
  const child = new EventEmitter();
  child.pid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  child.killed = false;
  child.kill = () => false;
  child.unref = () => {};
  Object.assign(child, extra);
  queueMicrotask(() => child.emit('spawn'));
  return child;
}

function execFileText(execFile, file, args, timeout = 3000) {
  return new Promise(resolve => {
    try {
      execFile(file, args, { windowsHide: true, timeout }, (error, stdout = '') => {
        resolve({
          ok: !error,
          stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        });
      });
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

function parseRegKeyBlocks(stdout) {
  const blocks = [];
  let current = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (/^HKEY_/i.test(line.trim())) {
      current = { key: line.trim(), values: Object.create(null), rawLines: [] };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    current.rawLines.push(line);
    const valMatch = /^\s+([^\s].*?)\s{2,}REG_(?:SZ|EXPAND_SZ|DWORD)\s+(.*)$/.exec(line);
    if (valMatch) {
      current.values[valMatch[1].trim().toLowerCase()] = valMatch[2].trim();
    }
  }
  return blocks;
}

function resolveCandidateFromUninstallBlock(block, exeNames, exists, envVars = {}) {
  const expandEnvVars = s => String(s || '').replace(/%([^%]+)%/g, (m, name) => envVars[name] || m);
  const displayIcon = expandEnvVars(block.values.displayicon || '');
  if (displayIcon) {
    const iconExe = cleanWindowsPathToken(displayIcon);
    if (iconExe && /\.(?:exe|cmd|bat)$/i.test(iconExe) && !isForbiddenDetectedShellPath(iconExe) && exists(iconExe)) {
      return iconExe;
    }
  }
  for (const field of ['quietuninstallstring', 'uninstallstring']) {
    const rawStr = expandEnvVars(block.values[field] || '');
    const uninst = cleanWindowsPathToken(rawStr);
    if (!uninst) continue;
    const dir = path.win32.dirname(uninst);
    for (const exe of exeNames) {
      const candidate = path.win32.join(dir, exe);
      if (!isForbiddenDetectedShellPath(candidate) && exists(candidate)) return candidate;
    }
  }
  const installLoc = cleanWindowsPathToken(expandEnvVars(block.values.installlocation || ''));
  if (installLoc) {
    for (const exe of exeNames) {
      const candidate = path.win32.join(installLoc, exe);
      if (!isForbiddenDetectedShellPath(candidate) && exists(candidate)) return candidate;
    }
  }
  return null;
}

export function createAppLauncher({
  spawn = defaultSpawn,
  execFile = defaultExecFile,
  exists = defaultExists,
  lstat = defaultLstat,
  mkdir = defaultMkdir,
  readFile = defaultReadFile,
  writeFile = defaultWriteFile,
  rename = defaultRename,
  unlink = defaultUnlink,
  readDir = defaultReadDir,
  pathStore = null,
  helperExecPath = null,
  helperAppPath = null,
  msixJobDir = null,
  cliLaunchDir = null,
  msixReceiptTimeoutMs = 6000,
  msixPollIntervalMs = 80,
  msixAliasHealthWindowMs = 450,
  platform: rawPlatform = process.platform,
  arch = process.arch,
  env = process.env,
  onAudit = null,
} = {}) {
  const platform = rawPlatform === 'windows' ? 'win32' : rawPlatform === 'macos' ? 'darwin' : rawPlatform;
  const effectiveAliasHealthMs = Math.max(10, Number(msixAliasHealthWindowMs) || 450);
  const commandForPlatform = platform === 'win32' ? 'where.exe' : 'which';
  const detectedPaths = new Map();
  const detectedMeta = new Map();
  const appxCache = new Map();
  const allowAliasLstatFallback = lstat !== defaultLstat || exists === defaultExists;

  function existsPathOrAlias(targetPath) {
    if (exists(targetPath)) return true;
    if (!allowAliasLstatFallback || typeof lstat !== 'function') return false;
    try {
      lstat(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  function maybeUpgradeCodexBinary(appId, candidatePath, isManual = false) {
    if (platform !== 'win32' || isManual) return candidatePath;
    if (appId === 'codex-cli') return resolveNativeCodexCliFromWrapper(candidatePath, exists, arch);
    if (appId === 'gemini-desktop') return resolveGeminiDesktopSquirrelExe(candidatePath, exists, readDir);
    return candidatePath;
  }

  function getAntigravityInstallDir() {
    const cached = detectedPaths.get('antigravity') || pathStore?.get?.('antigravity')?.path || null;
    if (!cached || typeof cached !== 'string') return null;
    if (platform === 'darwin') {
      const m = /^(.+?\.app)(?:[\\/]|$)/i.exec(cached);
      return m?.[1] || path.posix.dirname(cached);
    }
    return path.win32.dirname(cached);
  }

  function resolveExecutionAliasCandidates(spec, packageFamilyName, manifestAliasName = null) {
    const localAppData = env?.LOCALAPPDATA;
    if (!localAppData || typeof localAppData !== 'string') return [];
    const aliasNames = dedupeStrings([manifestAliasName, ...(spec?.aliasCandidates || [])]);
    const candidates = [];
    for (const aliasName of aliasNames) {
      candidates.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps', aliasName));
      if (packageFamilyName) {
        candidates.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps', packageFamilyName, aliasName));
      }
    }
    for (const candidate of candidates) {
      if (existsPathOrAlias(candidate)) return [candidate, ...candidates];
    }
    return candidates;
  }

  async function detectWindowsAppxPackage(appId) {
    if (platform !== 'win32') return null;
    const spec = MSIX_PACKAGE_SPECS[appId];
    if (!spec) return null;

    const cached = appxCache.get(appId);
    const nowMs = Date.now();
    const ttlMs = cached?.meta ? 60_000 : 5_000;
    if (cached && nowMs - cached.checkedAt < ttlMs) {
      return cached.meta;
    }

    let packageFamilyName = '';
    let installDir = '';
    let appxAppId = spec.defaultAppId;
    let executablePath = null;
    let executionAliasName = null;

    // PowerShell-free MSIX detection: query AppModel Repository registry directly & sort multi-version keys descending.
    const appModelPackagesRoot = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
    const collectMatchedCandidates = blocks => {
      const matched = [];
      for (const blk of blocks) {
        const keyLeaf = blk.key.split('\\').pop() || '';
        if (!keyLeaf.toLowerCase().startsWith(spec.defaultFamilyPrefix.toLowerCase())) continue;
        const parsedLeaf = parseAppxKeyLeafMeta(keyLeaf);
        if (!parsedLeaf) continue;
        matched.push({
          key: blk.key,
          packageFamilyName: parsedLeaf.packageFamilyName,
          versionParts: parsedLeaf.versionParts,
          rootFolder: typeof blk.values?.packagerootfolder === 'string' ? blk.values.packagerootfolder.trim() : '',
        });
      }
      return matched;
    };

    const regRootRes = await execFileText(execFile, 'reg.exe', [
      'query',
      appModelPackagesRoot,
      '/s', '/v', 'PackageRootFolder',
    ], 3500);
    let candidates = collectMatchedCandidates(parseRegKeyBlocks(regRootRes.stdout));
    if (!candidates.length) {
      const regSearchRes = await execFileText(execFile, 'reg.exe', [
        'query',
        appModelPackagesRoot,
        '/s', '/f', spec.packageName, '/k',
      ], 2500);
      candidates = collectMatchedCandidates(parseRegKeyBlocks(regSearchRes.stdout));
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const aExists = Boolean(a.rootFolder && exists(a.rootFolder));
        const bExists = Boolean(b.rootFolder && exists(b.rootFolder));
        if (aExists !== bExists) return aExists ? -1 : 1;
        const aHasRoot = Boolean(a.rootFolder);
        const bHasRoot = Boolean(b.rootFolder);
        if (aHasRoot !== bHasRoot) return aHasRoot ? -1 : 1;
        return compareAppxVersionsDesc(a.versionParts, b.versionParts);
      });
      for (const cand of candidates) {
        if (!cand.rootFolder && cand.key) {
          const single = await execFileText(execFile, 'reg.exe', ['query', cand.key, '/v', 'PackageRootFolder'], 1500);
          const singleBlks = parseRegKeyBlocks(single.stdout);
          cand.rootFolder = typeof singleBlks[0]?.values?.packagerootfolder === 'string'
            ? singleBlks[0].values.packagerootfolder.trim()
            : '';
        }
      }
      candidates.sort((a, b) => {
        const aExists = Boolean(a.rootFolder && exists(a.rootFolder));
        const bExists = Boolean(b.rootFolder && exists(b.rootFolder));
        if (aExists !== bExists) return aExists ? -1 : 1;
        const aHasRoot = Boolean(a.rootFolder);
        const bHasRoot = Boolean(b.rootFolder);
        if (aHasRoot !== bHasRoot) return aHasRoot ? -1 : 1;
        return compareAppxVersionsDesc(a.versionParts, b.versionParts);
      });
      const chosen = candidates[0];
      packageFamilyName = chosen.packageFamilyName;
      installDir = chosen.rootFolder || '';
      if (installDir) {
        const manifestPath = path.win32.join(installDir, 'AppxManifest.xml');
        if (exists(manifestPath)) {
          try {
            const pm = parseAppxManifestXml(readFile(manifestPath, 'utf8'), { packageFamilyName, installLocation: installDir });
            if (pm) {
              appxAppId = pm.appId || appxAppId;
              executablePath = pm.executablePath || executablePath;
              executionAliasName = pm.executionAliasName || executionAliasName;
            }
          } catch {}
        }
      }
    }

    // Even if Get-AppxPackage and AppModel reg fail, probe WindowsApps AppExecutionAlias + family dir.
    if (!packageFamilyName && env?.LOCALAPPDATA) {
      const winAppsDir = path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
      try {
        if (exists(winAppsDir)) {
          const entries = readDir(winAppsDir);
          const famDir = entries.find(d => d.toLowerCase().startsWith(spec.defaultFamilyPrefix.toLowerCase()));
          if (famDir) packageFamilyName = famDir;
        }
      } catch {}
    }

    const aliasCandidates = resolveExecutionAliasCandidates(spec, packageFamilyName, executionAliasName);
    const existingAlias = aliasCandidates.find(p => existsPathOrAlias(p)) || null;

    let meta = null;
    if (installDir || packageFamilyName || existingAlias) {
      if (!packageFamilyName && installDir) {
        const derived = deriveAumidFromWindowsAppsPath(`${installDir}\\app\\ChatGPT.exe`);
        if (derived) packageFamilyName = derived.split('!')[0];
      }
      if (!executablePath && installDir) {
        for (const rel of spec.relExeCandidates) {
          const candidate = path.win32.join(installDir, ...rel);
          if (exists(candidate)) {
            executablePath = candidate;
            break;
          }
        }
        if (!executablePath) {
          executablePath = path.win32.join(installDir, ...spec.relExeCandidates[0]);
        }
      }
      if (!executablePath && existingAlias) {
        executablePath = existingAlias;
      }
      const aumidCandidate = packageFamilyName ? `${packageFamilyName}!${appxAppId}` : null;
      const aumid = aumidCandidate && AUMID_PATTERN.test(aumidCandidate)
        ? aumidCandidate
        : (appId === 'codex-desktop' ? DEFAULT_CODEX_AUMID : null);

      if (aumid || existingAlias) {
        meta = Object.freeze({
          kind: 'appx',
          aumid: aumid || null,
          packageFamilyName: packageFamilyName || null,
          appId: appxAppId || spec.defaultAppId,
          installDir: installDir || null,
          executablePath: executablePath || aumid || existingAlias,
          executionAlias: existingAlias || aliasCandidates[0] || null,
        });
      }
    }
    appxCache.set(appId, { checkedAt: Date.now(), meta });
    return meta;
  }

  async function detectViaWindowsRegistry(appId) {
    if (platform !== 'win32') return null;
    const spec = REGISTRY_SEARCH_SPECS[appId];
    if (!spec) return null;

    // 1. Uninstall roots (HKCU, HKLM, HKLM WOW6432Node) -> DisplayIcon / UninstallString / InstallLocation
    const uninstallRoots = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ];
    for (const kw of spec.keywords) {
      for (const root of uninstallRoots) {
        const res = await execFileText(execFile, 'reg.exe', ['query', root, '/s', '/f', kw, '/d'], 3000);
        if (!res.stdout.trim()) continue;
        for (const blk of parseRegKeyBlocks(res.stdout)) {
          let resolved = resolveCandidateFromUninstallBlock(blk, spec.exeNames, exists, env);
          if (!resolved && blk.key && blk.values.displayname) {
            const fullKey = await execFileText(execFile, 'reg.exe', ['query', blk.key], 1500);
            const fullBlocks = parseRegKeyBlocks(fullKey.stdout);
            if (fullBlocks[0]) {
              resolved = resolveCandidateFromUninstallBlock(fullBlocks[0], spec.exeNames, exists, env);
            }
          }
          if (resolved && !isForbiddenDetectedShellPath(resolved)) return resolved;
        }
      }
    }

    // 2. App Paths
    const appPathRoots = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    ];
    for (const exe of spec.appPathExes) {
      for (const root of appPathRoots) {
        const res = await execFileText(execFile, 'reg.exe', ['query', `${root}\\${exe}`, '/ve'], 1500);
        if (!res.stdout.trim()) continue;
        for (const blk of parseRegKeyBlocks(res.stdout)) {
          for (const rawVal of Object.values(blk.values)) {
            const p = cleanWindowsPathToken(rawVal);
            if (p && !isForbiddenDetectedShellPath(p) && exists(p)) return p;
          }
        }
      }
    }

    // 3. URL protocol handler command
    const classRoots = ['HKCU\\Software\\Classes', 'HKLM\\Software\\Classes'];
    for (const proto of spec.protocols) {
      for (const root of classRoots) {
        const res = await execFileText(execFile, 'reg.exe', ['query', `${root}\\${proto}\\shell\\open\\command`, '/ve'], 1500);
        if (!res.stdout.trim()) continue;
        for (const blk of parseRegKeyBlocks(res.stdout)) {
          for (const rawVal of Object.values(blk.values)) {
            const p = cleanWindowsPathToken(rawVal);
            if (!p || isForbiddenDetectedShellPath(p)) continue;
            const pBase = path.win32.basename(p).toLowerCase();
            if (!spec.exeNames.some(exe => exe.toLowerCase() === pBase)) continue;
            if (exists(p)) return p;
          }
        }
      }
    }

    return null;
  }

  async function detectViaShortcutsOrRunningProcess(appId) {
    if (platform !== 'win32') return null;
    const spec = REGISTRY_SEARCH_SPECS[appId];
    if (!spec) return null;
    const searchDirs = dedupeStrings([
      env?.APPDATA ? path.win32.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
      (env?.PROGRAMDATA || env?.ProgramData) ? path.win32.join(env.PROGRAMDATA || env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
      env?.USERPROFILE ? path.win32.join(env.USERPROFILE, 'Desktop') : '',
    ]);
    const matchesKeyword = name => {
      const base = path.win32.basename(name, '.lnk').toLowerCase();
      return spec.keywords.some(kw => base.includes(kw.toLowerCase()));
    };
    const lnkCandidates = [];
    const scanLnkDir = (dir, depth) => {
      if (!dir || depth > 3 || lnkCandidates.length >= 8) return;
      let entries;
      try {
        entries = readDir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (lnkCandidates.length >= 8) break;
        if (typeof entry === 'string') {
          if (/\.lnk$/i.test(entry)) {
            if (matchesKeyword(entry)) lnkCandidates.push(path.win32.join(dir, entry));
          } else if (depth < 3 && !/\.[a-z0-9]{1,8}$/i.test(entry)) {
            scanLnkDir(path.win32.join(dir, entry), depth + 1);
          }
          continue;
        }
        const entryName = typeof entry?.name === 'string' ? entry.name : '';
        if (!entryName) continue;
        const fullPath = path.win32.join(dir, entryName);
        if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
          if (depth < 3) scanLnkDir(fullPath, depth + 1);
        } else if (/\.lnk$/i.test(entryName) && matchesKeyword(entryName)) {
          lnkCandidates.push(fullPath);
        }
      }
    };
    for (const rootDir of searchDirs) {
      if (!exists(rootDir)) continue;
      scanLnkDir(rootDir, 0);
      if (lnkCandidates.length >= 8) break;
    }
    for (const lnkPath of lnkCandidates) {
      let buf = null;
      try {
        const raw = readFile(lnkPath);
        buf = Buffer.isBuffer(raw) ? raw : null;
      } catch {
        buf = null;
      }
      if (!buf) continue;
      const target = cleanWindowsPathToken(parseWindowsLnkTargetPath(buf) || '');
      if (!target || isForbiddenDetectedShellPath(target)) continue;
      const targetBase = path.win32.basename(target).toLowerCase();
      if (!spec.exeNames.some(exe => exe.toLowerCase() === targetBase)) continue;
      if (exists(target)) return target;
    }
    return null;
  }

  function resolveAppxMeta(appId, executable) {
    if (platform !== 'win32') return null;
    const cached = detectedMeta.get(appId);
    if (cached?.kind === 'appx') return cached;
    const storeEntry = normalizeCachedAppxEntry(appId, pathStore?.get?.(appId) || null);
    if (storeEntry?.kind === 'appx') {
      const metaObj = Object.freeze({
        kind: 'appx',
        aumid: storeEntry.aumid || null,
        packageFamilyName: storeEntry.packageFamilyName || null,
        appId: storeEntry.appId || MSIX_PACKAGE_SPECS[appId]?.defaultAppId || 'App',
        executablePath: storeEntry.path,
        executionAlias: storeEntry.executionAlias || null,
      });
      detectedMeta.set(appId, metaObj);
      return metaObj;
    }
    if (typeof executable === 'string' && /[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(executable)) {
      const cacheEntry = appxCache.get(appId)?.meta;
      if (cacheEntry?.kind === 'appx') return cacheEntry;
      const derived = deriveAumidFromWindowsAppsPath(executable);
      if (derived) {
        const [packageFamilyName, appIdAttr] = derived.split('!');
        const aliasCandidates = resolveExecutionAliasCandidates(MSIX_PACKAGE_SPECS[appId], packageFamilyName);
        const existingAlias = aliasCandidates.find(p => existsPathOrAlias(p)) || aliasCandidates[0] || null;
        return Object.freeze({
          kind: 'appx',
          aumid: derived,
          packageFamilyName,
          appId: appIdAttr || 'App',
          executablePath: executable,
          executionAlias: existingAlias,
        });
      }
    }
    return null;
  }

  function spawnSafe(command, args, options) {
    let child;
    try {
      child = spawn(command, args, options);
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOENT'].includes(error?.code)) throw error;
      throwFail('LAUNCH_FAILED', '应用进程未能启动。');
    }
    if (!child || typeof child.once !== 'function') throwFail('LAUNCH_FAILED', '应用进程未能启动。');
    return child;
  }

  function spawnAppXViaShell(aumid) {
    if (typeof aumid !== 'string' || !AUMID_PATTERN.test(aumid)) {
      throwFail('TEMPLATE_INVALID', 'Windows 应用激活标识无效。');
    }
    const child = spawnSafe('explorer.exe', [`shell:AppsFolder\\${aumid}`], {
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    try { child.unref?.(); } catch {}
    try { child.dingtuShellActivated = true; } catch {}
    return child;
  }

  function persistDetectedEntry(appId, entry) {
    try {
      return pathStore?.setDetected?.(appId, entry) || null;
    } catch {
      return null;
    }
  }

  function normalizeCachedAppxEntry(appId, cachedEntry) {
    if (!cachedEntry || platform !== 'win32' || cachedEntry.kind !== 'appx') {
      return cachedEntry;
    }
    const rawAlias = typeof cachedEntry.executionAlias === 'string' ? cachedEntry.executionAlias.trim() : '';
    if (!rawAlias) return cachedEntry;
    const normAlias = path.win32.normalize(rawAlias);
    const aliasBase = path.win32.basename(normAlias);
    const aliasDir = path.win32.dirname(normAlias);
    const parentDir = path.win32.dirname(aliasDir);
    const localWinApps = typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
      ? path.win32.normalize(path.win32.join(env.LOCALAPPDATA.trim(), 'Microsoft', 'WindowsApps'))
      : null;
    let topDir = null;
    if (localWinApps && parentDir.toLowerCase() === localWinApps.toLowerCase() && aliasDir.toLowerCase() !== localWinApps.toLowerCase()) {
      topDir = localWinApps;
    } else if (/[\\/]Microsoft[\\/]WindowsApps$/i.test(parentDir) && !/[\\/]Microsoft[\\/]WindowsApps$/i.test(aliasDir)) {
      topDir = parentDir;
    }
    if (topDir && /\.exe$/i.test(aliasBase)) {
      const topCandidate = path.win32.join(topDir, aliasBase);
      if (topCandidate.toLowerCase() !== normAlias.toLowerCase() && existsPathOrAlias(topCandidate)) {
        const updated = persistDetectedEntry(appId, {
          path: cachedEntry.path,
          kind: 'appx',
          ...(cachedEntry.aumid ? { aumid: cachedEntry.aumid } : {}),
          ...(cachedEntry.packageFamilyName ? { packageFamilyName: cachedEntry.packageFamilyName } : {}),
          ...(cachedEntry.appId ? { appId: cachedEntry.appId } : {}),
          executionAlias: topCandidate,
        });
        return updated || { ...cachedEntry, executionAlias: topCandidate };
      }
    }
    return cachedEntry;
  }

  async function detect(app) {
    const { template, argv } = validateApp(app);
    if (!template.detect || template.detect.kind !== 'executable' || !Array.isArray(template.detect.names) || !template.detect.names.length) {
      return { status: 'unknown', reason: 'NO_EXECUTABLE_DETECTOR' };
    }

    // Step 0: Check persistent launch path cache (manual always takes precedence).
    const cachedEntry = normalizeCachedAppxEntry(app.id, pathStore?.get?.(app.id) || null);
    if (cachedEntry) {
      detectedPaths.set(app.id, cachedEntry.path);
      if (cachedEntry.kind === 'appx') {
        const metaObj = Object.freeze({
          kind: 'appx',
          aumid: cachedEntry.aumid || null,
          packageFamilyName: cachedEntry.packageFamilyName || null,
          appId: cachedEntry.appId || 'App',
          executablePath: cachedEntry.path,
          executionAlias: cachedEntry.executionAlias || null,
        });
        detectedMeta.set(app.id, metaObj);
        return {
          status: 'installed',
          path: cachedEntry.path,
          command: cachedEntry.aumid || cachedEntry.executionAlias || cachedEntry.path,
          kind: 'appx',
          ...(cachedEntry.aumid ? { aumid: cachedEntry.aumid } : {}),
          source: cachedEntry.source,
        };
      }
      detectedMeta.delete(app.id);
      const upgradedCachedPath = maybeUpgradeCodexBinary(app.id, cachedEntry.path, cachedEntry.source === 'manual');
      if (upgradedCachedPath !== cachedEntry.path) {
        detectedPaths.set(app.id, upgradedCachedPath);
        persistDetectedEntry(app.id, { path: upgradedCachedPath, kind: 'exe' });
      }
      return {
        status: 'installed',
        path: upgradedCachedPath,
        command: cachedEntry.source === 'manual' ? upgradedCachedPath : argv[0],
        source: cachedEntry.source,
      };
    }

    const extraCtx = { antigravityDir: getAntigravityInstallDir() };

    for (const name of template.detect.names) {
      if (typeof name !== 'string' || name.length === 0 || name.length > 1024 || /[\r\n\u0000]/.test(name) || (!pathLike(name) && !token.test(name))) {
        throwFail('TEMPLATE_INVALID', '应用检测名称无效。');
      }
      if (pathLike(name)) {
        if (exists(name)) {
          const resolvedName = maybeUpgradeCodexBinary(app.id, name);
          detectedPaths.set(app.id, resolvedName);
          detectedMeta.delete(app.id);
          persistDetectedEntry(app.id, { path: resolvedName, kind: 'exe' });
          return { status: 'installed', path: resolvedName, command: argv[0], source: 'detected' };
        }
        continue;
      }

      if (platform === 'win32') {
        for (const candidatePath of windowsStandardPaths(name, env, app.id, extraCtx)) {
          if (exists(candidatePath)) {
            const resolvedCandidate = maybeUpgradeCodexBinary(app.id, candidatePath);
            detectedPaths.set(app.id, resolvedCandidate);
            detectedMeta.delete(app.id);
            persistDetectedEntry(app.id, { path: resolvedCandidate, kind: 'exe' });
            return { status: 'installed', path: resolvedCandidate, command: resolvedCandidate, source: 'detected' };
          }
        }
      } else {
        for (const candidatePath of posixStandardPaths(name, env, extraCtx, app.id)) {
          if (exists(candidatePath)) {
            detectedPaths.set(app.id, candidatePath);
            detectedMeta.delete(app.id);
            persistDetectedEntry(app.id, { path: candidatePath, kind: 'exe' });
            return { status: 'installed', path: candidatePath, command: candidatePath, source: 'detected' };
          }
        }
      }

      const foundRaw = await new Promise(resolve => execFile(commandForPlatform, [name], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
        if (error || typeof stdout !== 'string' || !stdout.trim()) return resolve(null);
        if (platform !== 'win32') return resolve(stdout.trim().split(/\r?\n/)[0]);
        const filtered = filterWhereStdoutForApp(stdout, app.id);
        return resolve(pickBestWindowsExecutable(filtered));
      }));
      if (foundRaw) {
        const resolvedFound = maybeUpgradeCodexBinary(app.id, foundRaw);
        detectedPaths.set(app.id, resolvedFound);
        detectedMeta.delete(app.id);
        persistDetectedEntry(app.id, { path: resolvedFound, kind: 'exe' });
        return { status: 'installed', path: resolvedFound, command: argv[0], source: 'detected' };
      }
    }

    // Windows deep read-only fallback chain (Registry -> MSIX -> Shortcuts/Processes).
    if (platform === 'win32') {
      const regPath = await detectViaWindowsRegistry(app.id);
      if (regPath && !(MSIX_PACKAGE_SPECS[app.id] && /[\\/]WindowsApps[\\/]/i.test(regPath))) {
        const resolvedReg = maybeUpgradeCodexBinary(app.id, regPath);
        detectedPaths.set(app.id, resolvedReg);
        detectedMeta.delete(app.id);
        persistDetectedEntry(app.id, { path: resolvedReg, kind: 'exe' });
        return { status: 'installed', path: resolvedReg, command: resolvedReg, source: 'detected' };
      }

      if (MSIX_PACKAGE_SPECS[app.id]) {
        const appxMeta = await detectWindowsAppxPackage(app.id);
        if (appxMeta) {
          detectedMeta.set(app.id, appxMeta);
          detectedPaths.set(app.id, appxMeta.executablePath);
          persistDetectedEntry(app.id, {
            path: appxMeta.executablePath,
            kind: 'appx',
            aumid: appxMeta.aumid,
            packageFamilyName: appxMeta.packageFamilyName,
            appId: appxMeta.appId,
            executionAlias: appxMeta.executionAlias,
          });
          return {
            status: 'installed',
            path: appxMeta.executablePath,
            command: appxMeta.aumid || appxMeta.executionAlias || appxMeta.executablePath,
            kind: 'appx',
            ...(appxMeta.aumid ? { aumid: appxMeta.aumid } : {}),
            source: 'detected',
          };
        }
      }

      const shortcutPath = await detectViaShortcutsOrRunningProcess(app.id);
      if (shortcutPath && !isForbiddenDetectedShellPath(shortcutPath)) {
        if (MSIX_PACKAGE_SPECS[app.id] && /[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(shortcutPath)) {
          const appxMeta = (await detectWindowsAppxPackage(app.id)) || resolveAppxMeta(app.id, shortcutPath);
          if (appxMeta) {
            detectedMeta.set(app.id, appxMeta);
            detectedPaths.set(app.id, appxMeta.executablePath);
            persistDetectedEntry(app.id, {
              path: appxMeta.executablePath,
              kind: 'appx',
              aumid: appxMeta.aumid,
              packageFamilyName: appxMeta.packageFamilyName,
              appId: appxMeta.appId,
              executionAlias: appxMeta.executionAlias,
            });
            return {
              status: 'installed',
              path: appxMeta.executablePath,
              command: appxMeta.aumid || appxMeta.executionAlias || appxMeta.executablePath,
              kind: 'appx',
              ...(appxMeta.aumid ? { aumid: appxMeta.aumid } : {}),
              source: 'detected',
            };
          }
        }
        const resolvedShortcut = maybeUpgradeCodexBinary(app.id, shortcutPath);
        detectedPaths.set(app.id, resolvedShortcut);
        detectedMeta.delete(app.id);
        persistDetectedEntry(app.id, { path: resolvedShortcut, kind: 'exe' });
        return { status: 'installed', path: resolvedShortcut, command: resolvedShortcut, source: 'detected' };
      }
    }

    return { status: 'not-installed' };
  }

  function plan(app) {
    const { template, argv, env: templateEnv } = validateApp(app);
    const args = Object.freeze(argv.slice(1));
    const injection = Object.freeze({ args: Object.freeze([...args]), env: Object.freeze(resolveEnvironment(templateEnv, {}, { platform })) });
    return Object.freeze({
      appId: app.id,
      adapter: template.adapter,
      activation: template.adapter === 'electron-launch' ? 'restart-required' : 'immediate',
      command: argv[0],
      args,
      envKeys: Object.freeze(Object.keys(templateEnv)),
      injection,
    });
  }

  function resolveExecutableCommand(rawCommand, detectNames = [], appId = '') {
    const manualOrCached = appId ? pathStore?.get?.(appId) : null;
    if (manualOrCached?.source === 'manual' && manualOrCached.path) {
      return manualOrCached.path;
    }
    if (pathLike(rawCommand)) return maybeUpgradeCodexBinary(appId, rawCommand, false);
    const namesToProbe = [rawCommand, ...(Array.isArray(detectNames) ? detectNames : [])];
    const extraCtx = { antigravityDir: getAntigravityInstallDir() };
    if (platform === 'win32') {
      for (const candidateName of namesToProbe) {
        for (const fullPath of windowsStandardPaths(candidateName, env, appId, extraCtx)) {
          if (exists(fullPath)) return maybeUpgradeCodexBinary(appId, fullPath, false);
        }
      }
      return rawCommand;
    }
    for (const candidateName of namesToProbe) {
      for (const fullPath of posixStandardPaths(candidateName, env, extraCtx, appId)) {
        if (exists(fullPath)) return fullPath;
      }
    }
    return rawCommand;
  }

  async function launchMsixTier1DesktopPackage(appxMeta, msixArgs, msixEnv) {
    if (!appxMeta?.packageFamilyName || !appxMeta?.appId || !helperExecPath) {
      return { ok: false, reason: 'NO_PACKAGE_IDENTITY_HELPER' };
    }
    const jobDir = msixJobDir || getDefaultMsixJobDir();
    let job = null;
    try {
      job = writeMsixLaunchJob({
        jobDir,
        executable: appxMeta.executablePath,
        args: msixArgs,
        env: msixEnv,
        mkdir,
        writeFile,
        rename,
        unlink,
      });
    } catch {
      return { ok: false, reason: 'MSIX_JOB_WRITE_FAILED' };
    }

    const helperArgList = helperAppPath ? [helperAppPath, job.arg] : [job.arg];
    const helperArgsPsExpr = helperArgList.map(a => `$q + ${psSingleQuote(String(a))} + $q`).join(" + ' ' + ");
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      'Import-Module Appx -ErrorAction SilentlyContinue',
      '$q = [char]34',
      `$helperArgs = (${helperArgsPsExpr})`,
      `Invoke-CommandInDesktopPackage -PackageFamilyName ${psSingleQuote(appxMeta.packageFamilyName)} -AppId ${psSingleQuote(appxMeta.appId)} -Command ${psSingleQuote(helperExecPath)} -Args $helperArgs -PreventBreakaway`,
    ].join('; ');

    let psFailed = false;
    let psProc = null;
    let psExited = false;
    try {
      psProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      psProc?.once?.('error', () => { psExited = true; psFailed = true; });
      psProc?.once?.('exit', code => {
        psExited = true;
        if (typeof code === 'number' && code !== 0) psFailed = true;
      });
    } catch {
      try { if (exists(job.jobPath)) unlink(job.jobPath); } catch {}
      try { if (exists(job.receiptPath)) unlink(job.receiptPath); } catch {}
      return { ok: false, reason: 'POWERSHELL_SPAWN_FAILED' };
    }

    const deadline = Date.now() + Math.max(300, Number(msixReceiptTimeoutMs) || 6000);
    try {
      while (Date.now() < deadline) {
        if (exists(job.receiptPath)) {
          try {
            const receipt = JSON.parse(readFile(job.receiptPath, 'utf8'));
            if (receipt?.ok) {
              return {
                ok: true,
                child: buildSyntheticChild(receipt.pid, {
                  spawnfile: appxMeta.executablePath,
                  dingtuShellActivated: true,
                  dingtuMsixChannel: 'desktop-package',
                }),
              };
            }
            return { ok: false, reason: receipt?.errorCode || 'MSIX_HELPER_FAILED' };
          } catch {
            return { ok: false, reason: 'MSIX_RECEIPT_INVALID' };
          }
        }
        if (psFailed) {
          // Wait briefly once in case helper wrote receipt right before PS exited.
          await new Promise(r => setTimeout(r, Math.min(100, msixPollIntervalMs)));
          if (!exists(job.receiptPath)) break;
        } else {
          await new Promise(r => setTimeout(r, msixPollIntervalMs));
        }
      }
      return { ok: false, reason: psFailed ? 'INVOKE_DESKTOP_PACKAGE_FAILED' : 'MSIX_RECEIPT_TIMEOUT' };
    } finally {
      if (psProc && !psExited) {
        try { psProc.kill?.(); } catch {}
      }
      try { if (exists(job.jobPath)) unlink(job.jobPath); } catch {}
      try { if (exists(job.receiptPath)) unlink(job.receiptPath); } catch {}
    }
  }

  async function launchMsixTier2ExecutionAlias(appxMeta, msixArgs, mergedEnv) {
    const aliasPath = appxMeta?.executionAlias && existsPathOrAlias(appxMeta.executionAlias)
      ? appxMeta.executionAlias
      : null;
    if (!aliasPath) return { ok: false, reason: 'ALIAS_NOT_FOUND' };
    return await new Promise(resolve => {
      let child;
      let settled = false;
      let sawSpawn = false;
      let timer = null;
      const onSpawn = () => {
        sawSpawn = true;
      };
      const onError = err => {
        done({ ok: false, reason: err?.code || 'ALIAS_SPAWN_ERROR' });
      };
      const onExit = (code, signal) => {
        if (code === 0) {
          try { child.dingtuMsixChannel = 'execution-alias'; } catch {}
          try { child.dingtuShellActivated = true; } catch {}
          try { child.dingtuAlreadyExitedZero = true; } catch {}
          try { child.unref?.(); } catch {}
          done({ ok: true, child });
          return;
        }
        const reason = typeof code === 'number'
          ? `ALIAS_EARLY_EXIT_${code}`
          : (signal ? `ALIAS_SIGNAL_${signal}` : 'ALIAS_EARLY_EXIT');
        done({ ok: false, reason });
      };
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          const rm = child?.removeListener || child?.off;
          if (typeof rm === 'function') {
            rm.call(child, 'spawn', onSpawn);
            rm.call(child, 'error', onError);
            rm.call(child, 'exit', onExit);
          }
        } catch {}
      };
      const done = res => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      try {
        child = spawnSafe(aliasPath, msixArgs, {
          shell: false,
          windowsHide: false,
          detached: true,
          stdio: 'ignore',
          env: mergedEnv,
        });
      } catch (err) {
        done({ ok: false, reason: err?.code || 'ALIAS_SPAWN_FAILED' });
        return;
      }
      child.once('spawn', onSpawn);
      child.once('error', onError);
      child.once('exit', onExit);
      timer = setTimeout(() => {
        try { child.unref?.(); } catch {}
        try { child.dingtuMsixChannel = 'execution-alias'; } catch {}
        if (sawSpawn) {
          try { child.dingtuAlreadySpawned = true; } catch {}
        }
        done({ ok: true, child });
      }, effectiveAliasHealthMs);
    });
  }

  async function launchMsixWithSafeContext({ appId = '', appxMeta, mode, msixArgs, mergedEnv }) {
    const safeMsixEnv = stripForbiddenMsixEnv(mergedEnv);
    const hasIsolatedEnv = Boolean(safeMsixEnv.CODEX_HOME || safeMsixEnv.CLAUDE_CONFIG_DIR);
    const needsEnvPassThrough = mode === 'safe_tunnel' || hasIsolatedEnv;
    const sanitizeReason = raw => {
      if (typeof raw !== 'string') return 'UNKNOWN';
      const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 48);
      return cleaned || 'UNKNOWN';
    };
    // OpenAI Owl and Claude Desktop MSIX LocalCache isolation require explicit `--user-data-dir=`.
    const hasExplicitUserDataDir = Array.isArray(msixArgs) && msixArgs.some(a => typeof a === 'string' && a.startsWith('--user-data-dir='));
    let effectiveMsixArgs = msixArgs;
    if (!hasExplicitUserDataDir && typeof env?.APPDATA === 'string' && env.APPDATA.trim()) {
      if (appId === 'codex-desktop') {
        effectiveMsixArgs = [...msixArgs, `--user-data-dir=${path.win32.join(env.APPDATA.trim(), 'Codex', 'web', 'Codex')}`];
      } else if (appId === 'claude-desktop') {
        effectiveMsixArgs = [...msixArgs, `--user-data-dir=${path.win32.join(env.APPDATA.trim(), 'Claude-Dingtu-Default')}`];
      }
    }

    // Tier 2 first: PowerShell-free AppExecutionAlias direct spawn (< 25ms, avoids PowerShell/AppX VFS stall).
    // Restore only real host shell/profile vars (never cage overrides or KEYCHAIN_PATH) so ShellExecuteEx opens links in host browser.
    const tier2MsixEnv = restoreHostMsixBaseEnv(safeMsixEnv, env);
    const tier2 = await launchMsixTier2ExecutionAlias(appxMeta, effectiveMsixArgs, tier2MsixEnv);
    if (tier2.ok) {
      if (appxMeta?.executablePath && tier2.child && typeof tier2.child === 'object') {
        try { tier2.child.dingtuTargetExecutable = appxMeta.executablePath; } catch {}
      }
      return tier2.child;
    }

    // Tier 1 fallback: Invoke-CommandInDesktopPackage -> Dingtu headless helper
    const tier1 = await launchMsixTier1DesktopPackage(appxMeta, effectiveMsixArgs, safeMsixEnv);
    if (tier1.ok) {
      if (appxMeta?.executablePath && tier1.child && typeof tier1.child === 'object') {
        try { tier1.child.dingtuTargetExecutable = appxMeta.executablePath; } catch {}
      }
      return tier1.child;
    }

    const tier2Reason = sanitizeReason(tier2?.reason);
    const tier1Reason = sanitizeReason(tier1?.reason);

    // Tier 3: Strict fail-closed under safe_tunnel or explicit env isolation (NEVER fall back to naked spawnAppXViaShell)
    if (needsEnvPassThrough) {
      const details = {
        mode: typeof mode === 'string' ? mode : 'safe_tunnel',
        tier2Reason,
        tier1Reason,
        hasIsolatedEnv,
      };
      try {
        onAudit?.('msix_passthrough_unavailable', {
          code: 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE',
          ...details,
        });
      } catch {}
      const message = `商店版桌面应用代理与配置透传通道不可用（别名=${tier2Reason}，包通道=${tier1Reason}），fail-closed 已阻止裸启动以免串号或泄露。请在 Windows「应用执行别名」中启用对应别名，或改用官方独立安装包。`;
      const err = Object.assign(new Error(message), {
        code: 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE',
        details,
      });
      throw err;
    }

    if (mode === 'own_network' && !hasIsolatedEnv && appxMeta?.aumid) {
      return spawnAppXViaShell(appxMeta.aumid);
    }

    const details = {
      mode: typeof mode === 'string' ? mode : 'own_network',
      tier2Reason,
      tier1Reason,
      hasIsolatedEnv,
    };
    try {
      onAudit?.('msix_passthrough_unavailable', {
        code: 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE',
        ...details,
      });
    } catch {}
    throw Object.assign(
      new Error(`商店版桌面应用启动通道暂不可用（别名=${tier2Reason}，包通道=${tier1Reason}），请检查应用安装状态、Windows 应用执行别名或改用独立安装包。`),
      { code: 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE', details },
    );
  }

  async function launchMsixWithRescan({ appId, initialMeta, mode, msixArgs, mergedEnv }) {
    let activeMeta = initialMeta;
    if (
      activeMeta?.executablePath
      && /[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(activeMeta.executablePath)
      && !exists(activeMeta.executablePath)
    ) {
      appxCache.delete(appId);
      detectedMeta.delete(appId);
      detectedPaths.delete(appId);
      try { pathStore?.clear?.(appId); } catch {}
      const refreshedMeta = await detectWindowsAppxPackage(appId);
      if (refreshedMeta) {
        detectedMeta.set(appId, refreshedMeta);
        detectedPaths.set(appId, refreshedMeta.executablePath);
        persistDetectedEntry(appId, {
          path: refreshedMeta.executablePath,
          kind: 'appx',
          aumid: refreshedMeta.aumid,
          packageFamilyName: refreshedMeta.packageFamilyName,
          appId: refreshedMeta.appId,
          executionAlias: refreshedMeta.executionAlias,
        });
        activeMeta = refreshedMeta;
      }
    }
    return launchMsixWithSafeContext({ appId, appxMeta: activeMeta, mode, msixArgs, mergedEnv });
  }

  function launch(app) {
    const { template, argv, env: templateEnv } = validateApp(app);
    const cachedEntry = pathStore?.get?.(app.id);
    const exe = (cachedEntry?.source === 'manual' ? cachedEntry.path : null)
      || detectedPaths.get(app.id)
      || cachedEntry?.path
      || resolveExecutableCommand(argv[0], template.detect?.names, app.id);
    const appxMeta = resolveAppxMeta(app.id, exe);
    if (appxMeta?.aumid) return spawnAppXViaShell(appxMeta.aumid);
    const isElectronGui = template.adapter === 'electron-launch';
    const child = spawnSafe(exe, argv.slice(1), {
      shell: false,
      windowsHide: !isElectronGui,
      env: resolveEnvironment(templateEnv, env, { platform }),
      stdio: 'ignore',
      detached: isElectronGui,
    });
    if (isElectronGui) { try { child.unref?.(); } catch {} }
    return child;
  }

  function resolveEffectiveHttpProxyUrl(augmentation) {
    const candidate = typeof augmentation?.proxyUrl === 'string' ? augmentation.proxyUrl.trim() : '';
    if (candidate && isAllowedDingtuProxyUrl(candidate)) {
      try {
        const port = Number(new URL(candidate).port);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          return `http://${LOCAL_PROXY.host}:${port}`;
        }
      } catch {}
    }
    return LOCAL_PROXY.http;
  }

  function sanitizeBannerText(raw, fallback = '') {
    const text = typeof raw === 'string'
      ? raw.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim().slice(0, 64)
      : '';
    return text || fallback;
  }

  function buildLaunchStatusHint({ mode, effectiveProxyPort, proxyLabel, appLabel }) {
    const cleanApp = sanitizeBannerText(appLabel, 'app');
    if (mode === 'own_network') {
      return `[定途] 自有网络模式 · ${cleanApp}`;
    }
    const cleanExit = sanitizeBannerText(proxyLabel, '');
    const exitSuffix = cleanExit ? ` (${cleanExit})` : '';
    return `[定途] 已接入安全代理 127.0.0.1:${effectiveProxyPort}${exitSuffix} · ${cleanApp}`;
  }

  function launchWithSafeContext(app, augmentation = {}) {
    const { template, argv, env: templateEnv } = validateApp(app);
    const mode = augmentation?.mode === 'own_network' ? 'own_network' : 'safe_tunnel';
    const effectiveHttpProxyUrl = mode === 'own_network' ? null : resolveEffectiveHttpProxyUrl(augmentation);
    const rawExtraArgs = Array.isArray(augmentation?.extraArgs) ? augmentation.extraArgs : [];
    for (const arg of rawExtraArgs) {
      if (typeof arg !== 'string' || arg.length === 0 || arg.length > 512 || /[\r\n\u0000]/.test(arg)) {
        throwFail('SAFE_ENV_AUGMENTATION_INVALID', '安全沙箱附加参数无效。');
      }
    }
    const isForbiddenSwitchForApp = app.id === 'claude-desktop'
      ? isClaudeDesktopForbiddenCliSwitch
      : (app.id === 'gemini-desktop' ? isGeminiDesktopForbiddenCliSwitch : null);
    const extraArgs = isForbiddenSwitchForApp
      ? rawExtraArgs.filter(arg => !isForbiddenSwitchForApp(arg))
      : rawExtraArgs;
    const extraHasProxyServer = extraArgs.some(arg => arg.startsWith('--proxy-server='));
    const extraHasProxyBypass = extraArgs.some(arg => arg.startsWith('--proxy-bypass-list='));
    const baseArgs = (mode === 'own_network'
      ? argv.slice(1).filter(arg => !arg.startsWith('--proxy-server=') && !arg.startsWith('--proxy-bypass-list='))
      : argv.slice(1)
        .filter(arg => {
          if (extraHasProxyServer && arg.startsWith('--proxy-server=')) return false;
          if (extraHasProxyBypass && arg.startsWith('--proxy-bypass-list=')) return false;
          return true;
        })
        .map(arg => (arg.startsWith('--proxy-server=') ? `--proxy-server=${effectiveHttpProxyUrl}` : arg))
    ).filter(arg => (app.id === 'gemini-desktop' ? !isGeminiDesktopForbiddenCliSwitch(arg) : true));

    const mergedEnv = mode === 'own_network'
      ? resolveEnvironment({}, env, { platform })
      : resolveEnvironment(templateEnv, env, { platform });
    if (mode === 'own_network') {
      const allowedOwnKeys = new Set(OWN_NETWORK_PROXY_ENV_KEYS.map(k => (platform === 'win32' ? k.toLowerCase() : k)));
      for (const [key, value] of Object.entries(env || {})) {
        const lookupKey = platform === 'win32' ? key.toLowerCase() : key;
        if (!allowedOwnKeys.has(lookupKey) || typeof value !== 'string' || /[\r\n\u0000]/.test(value)) continue;
        if (!isDingtuProxyEnvValue(value)) {
          mergedEnv[key] = value;
        }
      }
    } else {
      mergedEnv.NODE_USE_ENV_PROXY = '1';
      if (mergedEnv.HTTP_PROXY && !mergedEnv.http_proxy) mergedEnv.http_proxy = mergedEnv.HTTP_PROXY;
      if (mergedEnv.HTTPS_PROXY && !mergedEnv.https_proxy) mergedEnv.https_proxy = mergedEnv.HTTPS_PROXY;
      if (mergedEnv.NO_PROXY && !mergedEnv.no_proxy) mergedEnv.no_proxy = mergedEnv.NO_PROXY;
      if (app.id !== 'antigravity-cli' && mergedEnv.ALL_PROXY && !mergedEnv.all_proxy) {
        mergedEnv.all_proxy = mergedEnv.ALL_PROXY;
      }
    }

    const stripKeys = Array.isArray(augmentation?.stripEnvKeys)
      ? [...new Set(augmentation.stripEnvKeys.filter(key => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))]
      : [];
    if (stripKeys.length) {
      for (const key of stripKeys) {
        if (!augmentation?.stripDingtuProxyOnly || isDingtuProxyEnvValue(mergedEnv[key])) {
          delete mergedEnv[key];
        }
        if (platform === 'win32') {
          const lower = key.toLowerCase();
          for (const existing of Object.keys(mergedEnv)) {
            if (existing.toLowerCase() === lower
                && (!augmentation?.stripDingtuProxyOnly || isDingtuProxyEnvValue(mergedEnv[existing]))) {
              delete mergedEnv[existing];
            }
          }
        }
      }
    }
    if (augmentation?.envPatch && typeof augmentation.envPatch === 'object') {
      for (const [key, value] of Object.entries(augmentation.envPatch)) {
        if (!safeAugmentationEnvKeys.has(key) || typeof value !== 'string' || /[\r\n\u0000]/.test(value)) {
          const safeKey = typeof key === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(key) ? key : 'unknown';
          throwFail('SAFE_ENV_AUGMENTATION_INVALID', `安全沙箱环境变量不在允许范围内 (${safeKey})。`);
        }
        mergedEnv[key] = value;
      }
    }

    for (const dirCandidate of [mergedEnv.CODEX_HOME, mergedEnv.CLAUDE_CONFIG_DIR, mergedEnv.GROK_HOME, mergedEnv.GEMINI_CLI_HOME]) {
      if (dirCandidate) { try { mkdir(dirCandidate, { recursive: true }); } catch {} }
    }
    for (const arg of extraArgs) {
      if (arg.startsWith('--user-data-dir=')) {
        const dirPath = arg.slice('--user-data-dir='.length);
        if (dirPath) { try { mkdir(dirPath, { recursive: true }); } catch {} }
      }
    }

    const effectiveCommand = (appId => {
      const cachedEntry = pathStore?.get?.(appId);
      const rawExecutable = typeof augmentation?.resolvedCommand === 'string' && augmentation.resolvedCommand.trim()
        ? augmentation.resolvedCommand
        : (
          (cachedEntry?.source === 'manual' ? cachedEntry.path : null)
          || detectedPaths.get(appId)
          || cachedEntry?.path
          || resolveExecutableCommand(argv[0], template.detect?.names, appId)
        );
      const isManualEntry = cachedEntry?.source === 'manual';
      const upgraded = maybeUpgradeCodexBinary(appId, rawExecutable, isManualEntry);
      if (upgraded !== rawExecutable && !isManualEntry) {
        detectedPaths.set(appId, upgraded);
        persistDetectedEntry(appId, { path: upgraded, kind: 'exe' });
      }
      return { executable: upgraded, isManualEntry };
    })(app.id);

    const validatedOverride = (() => {
      const ov = augmentation?.commandOverride;
      if (!ov) return null;
      if (typeof ov !== 'object' || Array.isArray(ov)) {
        throwFail('SAFE_ENV_AUGMENTATION_INVALID', '安全沙箱启动命令覆盖参数无效。');
      }
      const allowedOverrideCommands = new Set(['wsl.exe', '/usr/bin/sandbox-exec']);
      if (!allowedOverrideCommands.has(ov.command) || !Array.isArray(ov.args) || ov.args.length === 0) {
        throwFail('SAFE_ENV_AUGMENTATION_INVALID', '安全沙箱启动命令不在允许白名单内。');
      }
      for (const a of ov.args) {
        if (typeof a !== 'string' || a.length > 16384 || /\u0000/.test(a)) {
          throwFail('SAFE_ENV_AUGMENTATION_INVALID', '安全沙箱覆盖参数包含非法字符。');
        }
      }
      return { command: ov.command, args: [...ov.args] };
    })();

    const executable = effectiveCommand.executable;
    const isManualEntry = effectiveCommand.isManualEntry;

    // MSIX Store apps (only when NOT overridden by a manual non-MSIX executable path or cage wrapper).
    const isManualOverride = isManualEntry
      && !/[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(executable)
      && !/[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(executable);
    const appxMeta = (validatedOverride || isManualOverride) ? null : resolveAppxMeta(app.id, executable);
    if (appxMeta) {
      const msixArgs = [...baseArgs, ...extraArgs];
      return launchMsixWithRescan({ appId: app.id, initialMeta: appxMeta, mode, msixArgs, mergedEnv });
    }

    const isElectronGui = template.adapter === 'electron-launch';
    const guiJobLaunchFn = augmentation?.windowsJobHandle?.launchInJob || augmentation?.windowsJobHandle?.launchSuspendedInJob;
    const spawnElectronGuiTarget = (targetExe, targetArgs) => {
      if (isElectronGui && !validatedOverride && platform === 'win32' && typeof guiJobLaunchFn === 'function') {
        const spawnCwd = /[\\/]/.test(targetExe) ? path.win32.dirname(targetExe) : undefined;
        const launched = guiJobLaunchFn({
          command: targetExe,
          args: targetArgs,
          cwd: spawnCwd,
          env: mergedEnv,
          newConsole: false,
          isGui: true,
        });
        if (launched && typeof launched.then === 'function') {
          return launched.then(child => {
            if (targetExe && child && typeof child === 'object') {
              try { child.dingtuTargetExecutable = targetExe; } catch {}
            }
            return child;
          });
        }
        if (targetExe && launched && typeof launched === 'object') {
          try { launched.dingtuTargetExecutable = targetExe; } catch {}
        }
        return launched;
      }
      const child = spawnSafe(targetExe, targetArgs, {
        shell: false,
        windowsHide: !isElectronGui,
        env: mergedEnv,
        stdio: 'ignore',
        detached: isElectronGui,
      });
      if (isElectronGui) { try { child.unref?.(); } catch {} }
      if (targetExe && child && typeof child === 'object') {
        try { child.dingtuTargetExecutable = targetExe; } catch {}
      }
      return child;
    };

    if (
      platform === 'win32'
      && MSIX_PACKAGE_SPECS[app.id]
      && !validatedOverride
      && !isManualOverride
      && (!pathLike(executable) || /[\\/]WindowsApps[\\/]/i.test(executable))
    ) {
      const msixArgs = [...baseArgs, ...extraArgs];
      return (async () => {
        const scannedMeta = await detectWindowsAppxPackage(app.id);
        if (scannedMeta) {
          detectedMeta.set(app.id, scannedMeta);
          detectedPaths.set(app.id, scannedMeta.executablePath);
          persistDetectedEntry(app.id, {
            path: scannedMeta.executablePath,
            kind: 'appx',
            aumid: scannedMeta.aumid,
            packageFamilyName: scannedMeta.packageFamilyName,
            appId: scannedMeta.appId,
            executionAlias: scannedMeta.executionAlias,
          });
          return launchMsixWithRescan({ appId: app.id, initialMeta: scannedMeta, mode, msixArgs, mergedEnv });
        }
        const regCandidate = await detectViaWindowsRegistry(app.id);
        const regPath = regCandidate
          && !isForbiddenDetectedShellPath(regCandidate)
          && !/[\\/]WindowsApps[\\/]/i.test(regCandidate)
          ? regCandidate
          : null;
        const shortcutCandidate = regPath ? null : await detectViaShortcutsOrRunningProcess(app.id);
        const foundExe = regPath || (
          shortcutCandidate
            && !isForbiddenDetectedShellPath(shortcutCandidate)
            && !/[\\/]WindowsApps[\\/]/i.test(shortcutCandidate)
            ? shortcutCandidate
            : null
        );
        if (foundExe) {
          detectedMeta.delete(app.id);
          detectedPaths.set(app.id, foundExe);
          persistDetectedEntry(app.id, { path: foundExe, kind: 'exe' });
          return spawnElectronGuiTarget(foundExe, msixArgs);
        }
        throwFail(
          'APP_NOT_INSTALLED',
          `未在本机检测到已安装的 ${app.name || app.id}，请先安装应用或在工作台中手动指定启动路径。`,
        );
      })();
    }

    const effectiveProxyPort = (() => {
      if (effectiveHttpProxyUrl) {
        try {
          const parsedPort = Number(new URL(effectiveHttpProxyUrl).port);
          if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) return parsedPort;
        } catch {}
      }
      return LOCAL_PROXY.port;
    })();
    const statusHint = buildLaunchStatusHint({
      mode,
      effectiveProxyPort,
      proxyLabel: augmentation?.proxyLabel,
      appLabel: app.name || app.id,
    });

    if (platform === 'win32' && template.adapter === 'env-launch' && augmentation?.interactiveTerminal !== false) {
      const safeTitle = String(app.name || app.id)
        .replace(/[\r\n\u0000%&|<>^"]/g, '')
        .slice(0, 48);
      const windowTitle = `定途 · ${safeTitle || app.id}`;
      const allArgs = validatedOverride ? validatedOverride.args : [...baseArgs, ...extraArgs];
      const launchTargetExe = validatedOverride ? validatedOverride.command : executable;
      const launchCwd = resolveInteractiveCwd(env, 'win32', exists);
      const escapeBatchValue = value => String(value ?? '').replace(/[\r\n\u0000]/g, '').replace(/%/g, '%%');
      const escapeBatchEcho = value => String(value ?? '')
        .replace(/[\r\n\u0000]/g, '')
        .replace(/%/g, '%%')
        .replace(/([&|<>^()])/g, '^$1');
      const quoteBatchArg = arg => {
        const clean = String(arg ?? '').replace(/[\r\n\u0000]/g, '');
        return `"${clean.replace(/"/g, '\\"')}"`;
      };

      const unsetSeen = new Set();
      const stripStatements = [];
      for (const key of stripKeys) {
        if (!unsetSeen.has(key)) {
          unsetSeen.add(key);
          stripStatements.push(`set "${key}="`);
        }
      }
      if (augmentation?.stripDingtuProxyOnly) {
        for (const key of OWN_NETWORK_PROXY_ENV_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(mergedEnv, key) && !unsetSeen.has(key)) {
            unsetSeen.add(key);
            stripStatements.push(`set "${key}="`);
          }
        }
      }

      const envStatements = Object.keys(mergedEnv)
        .filter(key => safeAugmentationEnvKeys.has(key) || allowedEnv.has(key))
        .map(key => `set "${key}=${escapeBatchValue(mergedEnv[key])}"`);
      const cmdInvoke = allArgs.length
        ? `call ${quoteBatchArg(launchTargetExe)} ${allArgs.map(quoteBatchArg).join(' ')}`
        : `call ${quoteBatchArg(launchTargetExe)}`;
      const batchLines = [
        '@echo off',
        'chcp 65001 >nul',
        `title ${windowTitle}`,
        ...(launchCwd ? [`cd /d ${quoteBatchArg(launchCwd)}`] : []),
        ...stripStatements,
        ...envStatements,
        `echo ${escapeBatchEcho(statusHint)}`,
        cmdInvoke,
      ];
      const batchContent = `${batchLines.join('\r\n')}\r\n`;

      const launchRootDir = cliLaunchDir || path.join(os.tmpdir(), 'dingtu-cli-launchers');
      try {
        mkdir(launchRootDir, { recursive: true });
      } catch {}
      try {
        const cutoff = Date.now() - 3_600_000;
        const entries = readDir(launchRootDir) || [];
        for (const entry of entries) {
          const name = typeof entry === 'string' ? entry : entry?.name;
          const m = typeof name === 'string' ? /^launch-(\d+)-[a-z0-9-]+\.cmd$/i.exec(name) : null;
          if (m && Number(m[1]) > 0 && Number(m[1]) < cutoff) {
            try { unlink(path.join(launchRootDir, name)); } catch {}
          }
        }
      } catch {}
      const cmdFileName = `launch-${Date.now()}-${crypto.randomUUID()}.cmd`;
      const cmdPath = path.join(launchRootDir, cmdFileName);
      writeFile(cmdPath, batchContent, { encoding: 'utf8', mode: 0o700 });

      const launchJobFn = augmentation?.windowsJobHandle?.launchInJob || augmentation?.windowsJobHandle?.launchSuspendedInJob;
      if (typeof launchJobFn === 'function') {
        return launchJobFn({
          command: 'cmd.exe',
          args: ['/k', 'call', cmdPath],
          cwd: launchCwd || undefined,
          env: mergedEnv,
          newConsole: true,
        });
      }
      const child = spawnSafe(
        'cmd.exe',
        ['/c', 'start', '""', 'cmd.exe', '/k', 'call', `"${cmdPath}"`],
        {
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: true,
          detached: false,
          ...(launchCwd ? { cwd: launchCwd } : {}),
          env: mergedEnv,
          stdio: 'ignore',
        },
      );
      try { child.unref?.(); } catch {}
      try { child.dingtuShellActivated = true; } catch {}
      return child;
    }

    if (platform === 'darwin' && template.adapter === 'env-launch' && augmentation?.interactiveTerminal !== false) {
      const allArgs = validatedOverride ? validatedOverride.args : [...baseArgs, ...extraArgs];
      const launchTargetExe = validatedOverride ? validatedOverride.command : executable;
      const launchCwd = resolveInteractiveCwd(env, 'darwin', exists);
      const isCageTracked = Boolean(augmentation?.cageTracked || validatedOverride?.command === '/usr/bin/sandbox-exec');
      if (isCageTracked) {
        const child = spawnSafe(launchTargetExe, allArgs, {
          shell: false,
          windowsHide: true,
          detached: true,
          ...(launchCwd ? { cwd: launchCwd } : {}),
          env: mergedEnv,
          stdio: 'ignore',
        });
        try {
          if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
            child.dingtuProcessGroupId = child.pid;
          }
          child.dingtuShellActivated = true;
          child.unref?.();
        } catch {}
        return child;
      }
      const envPrefix = Object.keys(mergedEnv)
        .filter(key => safeAugmentationEnvKeys.has(key))
        .map(key => `${key}=${posixSingleQuote(mergedEnv[key])}`)
        .join(' ');
      const execCmd = [posixSingleQuote(launchTargetExe), ...allArgs.map(posixSingleQuote)].join(' ');
      const darwinStripCmds = augmentation?.stripDingtuProxyOnly
        ? [
            ...(stripKeys.length ? [`unset ${stripKeys.join(' ')}`] : []),
            'for k in HTTP_PROXY http_proxy HTTPS_PROXY https_proxy ALL_PROXY all_proxy WS_PROXY WSS_PROXY; do eval "v=\\${$k:-}"; case "$v" in '
              + `*127.0.0.1:${LOCAL_PROXY.port}*|*localhost:${LOCAL_PROXY.port}*|*'[::1]:${LOCAL_PROXY.port}'*|*127.0.0.1:1790[1-9]*|*127.0.0.1:1791[0-6]*) unset "$k" ;; esac; done`,
          ]
        : (stripKeys.length ? [`unset ${stripKeys.join(' ')}`] : []);
      const shellCmd = [
        ...(launchCwd ? [`cd -- ${posixSingleQuote(launchCwd)}`] : []),
        ...darwinStripCmds,
        `printf '%s\\n' ${posixSingleQuote(statusHint)}`,
        envPrefix ? `${envPrefix} ${execCmd}` : execCmd,
      ].join(' && ');
      const appleEscaped = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const appleScript = `tell application "Terminal"\nactivate\ndo script "${appleEscaped}"\nend tell`;
      const child = spawnSafe('osascript', ['-e', appleScript], {
        shell: false,
        windowsHide: true,
        detached: true,
        env: mergedEnv,
        stdio: 'ignore',
      });
      try { child.unref?.(); } catch {}
      try { child.dingtuShellActivated = true; } catch {}
      return child;
    }

    const spawnExe = validatedOverride ? validatedOverride.command : executable;
    const spawnArgs = validatedOverride ? validatedOverride.args : [...baseArgs, ...extraArgs];
    return spawnElectronGuiTarget(spawnExe, spawnArgs);
  }

  function resolveCommandPath(app) {
    try {
      const { template, argv } = validateApp(app);
      const cachedEntry = pathStore?.get?.(app.id);
      const rawExecutable = (cachedEntry?.source === 'manual' ? cachedEntry.path : null)
        || detectedPaths.get(app.id)
        || cachedEntry?.path
        || resolveExecutableCommand(argv[0], template.detect?.names, app.id);
      return maybeUpgradeCodexBinary(app.id, rawExecutable, cachedEntry?.source === 'manual') || argv[0];
    } catch {
      return null;
    }
  }

  return Object.freeze({ detect, plan, launch, launchWithSafeContext, resolveCommandPath });
}

export { resolveEnvironment };
