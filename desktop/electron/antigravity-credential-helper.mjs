import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ANTIGRAVITY_WINDOWS_TARGET = 'gemini:antigravity';
export const ANTIGRAVITY_WINDOWS_USERNAME = 'antigravity';
const MAX_WINDOWS_CREDENTIAL_BYTES = 5 * 512; // 2560 UTF-8 bytes
const isWindowsPlatform = value => value === 'win32' || value === 'windows';

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function cleanText(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function pauseSyncMs(ms) {
  try { Atomics.wait(sleepBuf, 0, 0, ms); } catch {}
}

function atomicWriteText(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (!lockCodes.has(err?.code) || attempt === 4) {
        if (lockCodes.has(err?.code)) {
          try {
            writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
            try { unlinkSync(tmp); } catch {}
            return;
          } catch {}
        }
        try { unlinkSync(tmp); } catch {}
        throw err;
      }
      pauseSyncMs(40 * (attempt + 1));
    }
  }
}

function formatExpiryIso(expiry) {
  if (typeof expiry === 'string' && expiry.trim() && Number.isFinite(Date.parse(expiry))) {
    return new Date(Date.parse(expiry)).toISOString();
  }
  if (typeof expiry === 'number' && Number.isFinite(expiry)) {
    const ms = expiry > 1e12 ? expiry : expiry * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(Date.now() + 3600_000).toISOString();
}

export function buildAntigravityCredentialJson({
  accessToken = '',
  refreshToken = '',
  idToken = null,
  expiry = null,
  email = null,
  omitIdToken = false,
} = {}) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) {
    throw fail('CREDENTIAL_WRITE_FAILED', 'Antigravity 凭据缺少 refresh_token，无法写入本机。');
  }
  const cleanAccess = typeof accessToken === 'string' ? accessToken.trim() : '';
  const payload = {
    token: {
      access_token: cleanAccess,
      token_type: 'Bearer',
      refresh_token: cleanRefresh,
      expiry: formatExpiryIso(expiry),
    },
    auth_method: 'consumer',
  };
  const cleanEmail = cleanText(email || '', 160);
  if (cleanEmail && cleanEmail.includes('@')) {
    payload.id_token_email = cleanEmail;
  }
  if (!omitIdToken && typeof idToken === 'string' && idToken.trim()) {
    payload.id_token = idToken.trim();
  }
  let serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WINDOWS_CREDENTIAL_BYTES && payload.id_token) {
    // Drop optional heavy id_token JWT first (preserving ~35B id_token_email) to stay well under
    // Windows CredWriteW 2560-byte cap.
    delete payload.id_token;
    serialized = JSON.stringify(payload);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WINDOWS_CREDENTIAL_BYTES && payload.id_token_email) {
    delete payload.id_token_email;
    serialized = JSON.stringify(payload);
  }
  return serialized;
}

export function parseAntigravityCredentialJson(rawSecret) {
  if (typeof rawSecret !== 'string') return null;
  let trimmed = rawSecret.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('go-keyring-base64:')) {
    try {
      trimmed = Buffer.from(trimmed.slice('go-keyring-base64:'.length), 'base64').toString('utf8').trim();
    } catch {
      return null;
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const tok = parsed?.token;
  if (!tok || typeof tok !== 'object') return null;
  const refreshToken = typeof tok.refresh_token === 'string' && tok.refresh_token.trim() ? tok.refresh_token.trim() : null;
  const accessToken = typeof tok.access_token === 'string' && tok.access_token.trim() ? tok.access_token.trim() : null;
  if (!refreshToken && !accessToken) return null;
  const rawEmail = cleanText(parsed?.id_token_email || parsed?.email || '', 160);
  const idTokenEmail = rawEmail && rawEmail.includes('@') ? rawEmail : null;
  return {
    accessToken,
    refreshToken,
    tokenType: typeof tok.token_type === 'string' ? tok.token_type : 'Bearer',
    expiry: typeof tok.expiry === 'string' ? tok.expiry : null,
    idToken: typeof parsed?.id_token === 'string' && parsed.id_token.trim() ? parsed.id_token.trim() : null,
    idTokenEmail,
    authMethod: typeof parsed?.auth_method === 'string' ? parsed.auth_method : 'consumer',
  };
}

export function buildWindowsPowerShellScript() {
  return `$ErrorActionPreference = 'Stop'
$script:stage = 'init'
$script:nativeCode = $null
$script:failureReason = $null
try {
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$script:stage = 'compile'
$asmName = New-Object System.Reflection.AssemblyName('DingtuAdvapiCredDyn')
$asmBuilder = [System.AppDomain]::CurrentDomain.DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
$modBuilder = $asmBuilder.DefineDynamicModule('DingtuAdvapiCredMod')
$tb = $modBuilder.DefineType('DingtuAgCredNative', ([System.Reflection.TypeAttributes]::Public -bor [System.Reflection.TypeAttributes]::Abstract -bor [System.Reflection.TypeAttributes]::Sealed))
$preserveSig = [System.Reflection.MethodImplAttributes]::PreserveSig
$dllAttrCtor = [System.Runtime.InteropServices.DllImportAttribute].GetConstructor(@([string]))
$setLastErrField = [System.Runtime.InteropServices.DllImportAttribute].GetField('SetLastError')
$charSetField = [System.Runtime.InteropServices.DllImportAttribute].GetField('CharSet')
$entryField = [System.Runtime.InteropServices.DllImportAttribute].GetField('EntryPoint')
$pAttrs = [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static -bor [System.Reflection.MethodAttributes]::PinvokeImpl -bor [System.Reflection.MethodAttributes]::HideBySig

function Add-WinCredMethod($name, $retType, $paramTypes) {
  $mb = $tb.DefineMethod($name, $pAttrs, $retType, $paramTypes)
  $mb.SetImplementationFlags($preserveSig)
  $cab = New-Object System.Reflection.Emit.CustomAttributeBuilder(
    $dllAttrCtor,
    @('advapi32.dll'),
    [System.Reflection.FieldInfo[]]@($setLastErrField, $charSetField, $entryField),
    @($true, [System.Runtime.InteropServices.CharSet]::Unicode, $name)
  )
  $mb.SetCustomAttribute($cab)
  return $mb
}

$mRead = Add-WinCredMethod 'CredReadW' ([bool]) @([string], [uint32], [uint32], [IntPtr].MakeByRefType())
$mWrite = Add-WinCredMethod 'CredWriteW' ([bool]) @([IntPtr], [uint32])
[void](Add-WinCredMethod 'CredFree' ([void]) @([IntPtr]))
$mGetLastErr = [System.Runtime.InteropServices.Marshal].GetMethod('GetLastWin32Error')
$wAttrs = [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static

# Capture Marshal.GetLastWin32Error() inside the same managed frame immediately after P/Invoke returns;
# returning to the PowerShell interpreter between Cred* and GetLastWin32Error overwrites LastError.
$wRead = $tb.DefineMethod('ReadWithErr', $wAttrs, [int], @([string], [IntPtr].MakeByRefType()))
$ilRead = $wRead.GetILGenerator()
$lblReadOk = $ilRead.DefineLabel()
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ldarg_0)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ldc_I4_1)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ldc_I4_0)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ldarg_1)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Call, $mRead)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Brtrue_S, $lblReadOk)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Call, $mGetLastErr)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ret)
$ilRead.MarkLabel($lblReadOk)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ldc_I4_0)
$ilRead.Emit([System.Reflection.Emit.OpCodes]::Ret)

$wWrite = $tb.DefineMethod('WriteWithErr', $wAttrs, [int], @([IntPtr]))
$ilWrite = $wWrite.GetILGenerator()
$lblWriteOk = $ilWrite.DefineLabel()
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Ldarg_0)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Ldc_I4_0)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Call, $mWrite)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Brtrue_S, $lblWriteOk)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Call, $mGetLastErr)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Ret)
$ilWrite.MarkLabel($lblWriteOk)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Ldc_I4_0)
$ilWrite.Emit([System.Reflection.Emit.OpCodes]::Ret)

$DingtuNative = $tb.CreateType()

function Read-WinCredUtf8([string]$target) {
  $ptr = [IntPtr]::Zero
  $rErr = $DingtuNative::ReadWithErr($target, [ref]$ptr)
  if ($rErr -ne 0 -or $ptr -eq [IntPtr]::Zero) {
    if ($rErr -eq 1168 -or ($rErr -eq 0 -and $ptr -eq [IntPtr]::Zero)) { return $null }
    $script:nativeCode = $rErr
    $script:failureReason = 'WIN32_ERROR'
    throw (New-Object System.ComponentModel.Win32Exception($rErr))
  }
  try {
    $is64 = ([IntPtr]::Size -eq 8)
    $szOff = if ($is64) { 32 } else { 24 }
    $bpOff = if ($is64) { 40 } else { 28 }
    $blobSize = [System.Runtime.InteropServices.Marshal]::ReadInt32($ptr, $szOff)
    $blobPtr = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($ptr, $bpOff)
    if ($blobSize -le 0 -or $blobPtr -eq [IntPtr]::Zero) { return $null }
    $buf = New-Object byte[] $blobSize
    try {
      [System.Runtime.InteropServices.Marshal]::Copy($blobPtr, $buf, 0, $blobSize)
      return [System.Text.Encoding]::UTF8.GetString($buf)
    } finally {
      [Array]::Clear($buf, 0, $buf.Length)
    }
  } finally {
    $DingtuNative::CredFree($ptr)
  }
}

function Write-WinCredUtf8([string]$target, [string]$userName, [string]$value) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($value)
  if ($bytes.Length -lt 1 -or $bytes.Length -gt ${MAX_WINDOWS_CREDENTIAL_BYTES}) {
    [Array]::Clear($bytes, 0, $bytes.Length)
    $script:failureReason = 'TOO_LARGE'
    throw 'ANTIGRAVITY_CREDENTIAL_TOO_LARGE'
  }
  $is64 = ([IntPtr]::Size -eq 8)
  $structSize = if ($is64) { 80 } else { 52 }
  $structPtr = [IntPtr]::Zero
  $targetPtr = [IntPtr]::Zero
  $commentPtr = [IntPtr]::Zero
  $userPtr = [IntPtr]::Zero
  $blobPtr = [IntPtr]::Zero
  $cleanUser = if ([string]::IsNullOrEmpty($userName)) { '${ANTIGRAVITY_WINDOWS_USERNAME}' } else { $userName }
  try {
    $structPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($structSize)
    for ($i = 0; $i -lt $structSize; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($structPtr, $i, 0) }
    $targetPtr = [System.Runtime.InteropServices.Marshal]::StringToHGlobalUni($target)
    $commentPtr = [System.Runtime.InteropServices.Marshal]::StringToHGlobalUni('Antigravity OAuth credential')
    $userPtr = [System.Runtime.InteropServices.Marshal]::StringToHGlobalUni($cleanUser)
    $blobPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blobPtr, $bytes.Length)
    [System.Runtime.InteropServices.Marshal]::WriteInt32($structPtr, 4, 1)
    if ($is64) {
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 8, $targetPtr)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 16, $commentPtr)
      [System.Runtime.InteropServices.Marshal]::WriteInt32($structPtr, 32, $bytes.Length)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 40, $blobPtr)
      [System.Runtime.InteropServices.Marshal]::WriteInt32($structPtr, 48, 2)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 72, $userPtr)
    } else {
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 8, $targetPtr)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 12, $commentPtr)
      [System.Runtime.InteropServices.Marshal]::WriteInt32($structPtr, 24, $bytes.Length)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 28, $blobPtr)
      [System.Runtime.InteropServices.Marshal]::WriteInt32($structPtr, 32, 2)
      [System.Runtime.InteropServices.Marshal]::WriteIntPtr($structPtr, 48, $userPtr)
    }
    $wErr = $DingtuNative::WriteWithErr($structPtr)
    if ($wErr -ne 0) {
      $script:nativeCode = $wErr
      if ($wErr -eq 8) {
        $script:failureReason = 'CAPACITY'
        throw 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'
      }
      $script:failureReason = 'WIN32_ERROR'
      throw (New-Object System.ComponentModel.Win32Exception($wErr))
    }
  } finally {
    if ($blobPtr -ne [IntPtr]::Zero) {
      [System.Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $bytes.Length), 0, $blobPtr, $bytes.Length)
      [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blobPtr)
    }
    if ($targetPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($targetPtr) }
    if ($commentPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($commentPtr) }
    if ($userPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($userPtr) }
    if ($structPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($structPtr) }
    [Array]::Clear($bytes, 0, $bytes.Length)
  }
}

$script:stage = 'request'
$rawReq = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($rawReq)) { $script:failureReason = 'EMPTY_REQUEST'; throw 'EMPTY_REQUEST' }
$req = $rawReq | ConvertFrom-Json
if ($req.target -ne '${ANTIGRAVITY_WINDOWS_TARGET}') { $script:failureReason = 'INVALID_TARGET'; throw 'INVALID_TARGET' }
if ($req.operation -eq 'read') {
  $script:stage = 'read'
  $val = Read-WinCredUtf8 $req.target
  [Console]::Out.Write((@{ ok = $true; found = ($null -ne $val); valueB64 = $(if ($null -ne $val) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($val)) } else { $null }) } | ConvertTo-Json -Compress))
} elseif ($req.operation -eq 'write') {
  $script:stage = 'write'
  $val = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.valueB64))
  Write-WinCredUtf8 $req.target $req.userName $val
  [Console]::Out.Write((@{ ok = $true } | ConvertTo-Json -Compress))
} else {
  $script:failureReason = 'INVALID_OP'
  throw 'INVALID_OP'
}
} catch {
  $cause = $_.Exception
  while ($null -ne $cause -and $cause -isnot [System.ComponentModel.Win32Exception]) { $cause = $cause.InnerException }
  if ($null -eq $script:nativeCode -and $null -ne $cause) { $script:nativeCode = $cause.NativeErrorCode }
  if ($null -eq $script:failureReason) {
    if ($script:nativeCode -eq 8) { $script:failureReason = 'CAPACITY' }
    elseif ($null -ne $script:nativeCode) { $script:failureReason = 'WIN32_ERROR' }
    else { $script:failureReason = 'RUNTIME_ERROR' }
  }
  $failure = @{ ok = $false; stage = $script:stage; reason = $script:failureReason }
  if ($null -ne $script:nativeCode) { $failure.nativeCode = $script:nativeCode }
  [Console]::Out.Write(($failure | ConvertTo-Json -Compress))
  exit 1
}
`;
}

export function buildWindowsCSharpPowerShellScript() {
  return `$ErrorActionPreference = 'Stop'
$script:stage = 'init'
$script:nativeCode = $null
$script:failureReason = $null
try {
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$script:stage = 'compile'
$nativeCodeSrc = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class DingtuAgCredCs {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree")]
    private static extern void CredFree(IntPtr credential);

    public static string ReadUtf8(string target) {
        IntPtr ptr;
        if (!CredRead(target, 1, 0, out ptr)) {
            int err = Marshal.GetLastWin32Error();
            if (err == 1168) return null;
            throw new Win32Exception(err);
        }
        try {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
            if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return null;
            byte[] buf = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, buf, 0, buf.Length);
            string result = Encoding.UTF8.GetString(buf);
            Array.Clear(buf, 0, buf.Length);
            return result;
        } finally {
            CredFree(ptr);
        }
    }

    public static void WriteUtf8(string target, string userName, string value) {
        byte[] bytes = Encoding.UTF8.GetBytes(value);
        if (bytes.Length < 1 || bytes.Length > ${MAX_WINDOWS_CREDENTIAL_BYTES}) {
            Array.Clear(bytes, 0, bytes.Length);
            throw new InvalidOperationException("ANTIGRAVITY_CREDENTIAL_TOO_LARGE");
        }
        IntPtr blob = IntPtr.Zero;
        try {
            blob = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, blob, bytes.Length);
            CREDENTIAL cred = new CREDENTIAL {
                Flags = 0,
                Type = 1,
                TargetName = target,
                Comment = "Antigravity OAuth credential",
                CredentialBlobSize = (uint)bytes.Length,
                CredentialBlob = blob,
                Persist = 2,
                AttributeCount = 0,
                Attributes = IntPtr.Zero,
                TargetAlias = null,
                UserName = string.IsNullOrEmpty(userName) ? "${ANTIGRAVITY_WINDOWS_USERNAME}" : userName
            };
            if (!CredWrite(ref cred, 0)) {
                int err = Marshal.GetLastWin32Error();
                throw new Win32Exception(err);
            }
        } finally {
            if (blob != IntPtr.Zero) {
                Marshal.Copy(new byte[bytes.Length], 0, blob, bytes.Length);
                Marshal.FreeHGlobal(blob);
            }
            Array.Clear(bytes, 0, bytes.Length);
        }
    }
}
'@
Add-Type -TypeDefinition $nativeCodeSrc -Language CSharp -ErrorAction Stop
$script:stage = 'request'
$rawReq = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($rawReq)) { $script:failureReason = 'EMPTY_REQUEST'; throw 'EMPTY_REQUEST' }
$req = $rawReq | ConvertFrom-Json
if ($req.target -ne '${ANTIGRAVITY_WINDOWS_TARGET}') { $script:failureReason = 'INVALID_TARGET'; throw 'INVALID_TARGET' }
if ($req.operation -eq 'read') {
  $script:stage = 'read'
  $val = [DingtuAgCredCs]::ReadUtf8($req.target)
  [Console]::Out.Write((@{ ok = $true; found = ($null -ne $val); valueB64 = $(if ($null -ne $val) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($val)) } else { $null }) } | ConvertTo-Json -Compress))
} elseif ($req.operation -eq 'write') {
  $script:stage = 'write'
  $val = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.valueB64))
  [DingtuAgCredCs]::WriteUtf8($req.target, $req.userName, $val)
  [Console]::Out.Write((@{ ok = $true } | ConvertTo-Json -Compress))
} else {
  $script:failureReason = 'INVALID_OP'
  throw 'INVALID_OP'
}
} catch {
  $cause = $_.Exception
  while ($null -ne $cause -and $cause -isnot [System.ComponentModel.Win32Exception]) { $cause = $cause.InnerException }
  if ($null -ne $cause) { $script:nativeCode = $cause.NativeErrorCode }
  if ($null -eq $script:failureReason) {
    if ($script:nativeCode -eq 8) { $script:failureReason = 'CAPACITY' }
    elseif ($null -ne $script:nativeCode) { $script:failureReason = 'WIN32_ERROR' }
    else { $script:failureReason = 'RUNTIME_ERROR' }
  }
  $failure = @{ ok = $false; stage = $script:stage; reason = $script:failureReason }
  if ($null -ne $script:nativeCode) { $failure.nativeCode = $script:nativeCode }
  [Console]::Out.Write(($failure | ConvertTo-Json -Compress))
  exit 1
}
`;
}

function resolvePowerShellExecutable() {
  const sysRoot = process.env.SystemRoot || process.env.windir;
  if (typeof sysRoot === 'string' && sysRoot.trim()) {
    const candidate = path.join(sysRoot.trim(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'powershell.exe';
}

function classifyWindowsCredentialFailure({ stderr = '', parsed = null, fallbackReason = 'EXIT_NONZERO' } = {}) {
  if (parsed?.reason === 'CAPACITY' || parsed?.nativeCode === 8 || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(stderr)) {
    return 'CAPACITY';
  }
  if (parsed?.reason === 'TOO_LARGE' || /ANTIGRAVITY_CREDENTIAL_TOO_LARGE/.test(stderr)) {
    return 'TOO_LARGE';
  }
  if (/malicious content|antivirus|AMSI|防病毒|恶意内容|ScriptContainedMaliciousContent/i.test(stderr)) {
    return 'AMSI_BLOCKED';
  }
  if (/ConstrainedLanguage|language mode|CannotInvokeMethod|仅在核心类型上支持|方法调用仅受支持/i.test(stderr)) {
    return 'CONSTRAINED_LANGUAGE';
  }
  if (Number.isInteger(parsed?.nativeCode)) {
    return 'WIN32_ERROR';
  }
  if (typeof parsed?.reason === 'string' && /^[A-Z0-9_]{1,48}$/.test(parsed.reason)) {
    return parsed.reason;
  }
  return fallbackReason;
}

function parseJsonLinesTail(out) {
  const lines = String(out || '').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

function runWindowsPowerShellScriptOnce({
  psExecutable,
  script,
  requestPayload,
  timeoutMs,
  engine,
  spawnImpl = spawn,
}) {
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise(resolve => {
    let child;
    try {
      child = spawnImpl(psExecutable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, engine, stage: 'spawn', reason: 'SPAWN_ERROR', win32Code: null });
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, engine, stage: 'timeout', reason: 'TIMEOUT', win32Code: null });
    }, timeoutMs);

    child.stdout?.on('data', c => stdoutChunks.push(c));
    child.stderr?.on('data', c => stderrChunks.push(c));
    child.stdin?.on('error', () => {});
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, engine, stage: 'spawn', reason: 'SPAWN_ERROR', win32Code: null });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const errOut = Buffer.concat(stderrChunks).toString('utf8').trim();
      const parsed = parseJsonLinesTail(out);
      if (code === 0 && parsed?.ok === true) {
        resolve({ ok: true, result: parsed });
        return;
      }
      const reason = classifyWindowsCredentialFailure({
        stderr: errOut,
        parsed,
        fallbackReason: parsed ? 'EXIT_NONZERO' : (code !== 0 ? 'EXIT_NONZERO' : 'INVALID_OUTPUT'),
      });
      const stage = typeof parsed?.stage === 'string' && /^[a-z0-9_]{1,24}$/.test(parsed.stage)
        ? parsed.stage
        : (code !== 0 && !out ? 'init' : 'unknown');
      const win32Code = Number.isInteger(parsed?.nativeCode) ? parsed.nativeCode : null;
      resolve({ ok: false, engine, stage, reason, win32Code });
    });
    try {
      child.stdin?.write(requestPayload, 'utf8');
      child.stdin?.end();
    } catch {}
  });
}

function buildWindowsExecFailureError(failure) {
  const details = Object.freeze({
    engine: failure.engine,
    stage: failure.stage,
    reason: failure.reason,
    ...(Number.isInteger(failure.win32Code) ? { win32Code: failure.win32Code } : {}),
  });
  if (failure.reason === 'CAPACITY' || failure.win32Code === 8) {
    return Object.assign(fail('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY', 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'), { details });
  }
  if (failure.reason === 'TOO_LARGE') {
    return Object.assign(fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。'), { details });
  }
  if (failure.reason === 'TIMEOUT') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '读取或写入 Windows 凭据管理器超时。'), { details });
  }
  if (failure.reason === 'SPAWN_ERROR') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '无法启动 Windows 凭据辅助进程。'), { details });
  }
  if (failure.reason === 'AMSI_BLOCKED' || failure.reason === 'CONSTRAINED_LANGUAGE') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据被本机安全软件或系统策略拦截，请将定途加入信任区后重试。'), { details });
  }
  if (failure.win32Code === 5 || failure.win32Code === 1312) {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '当前 Windows 登录会话无权访问系统凭据管理器，请重新登录系统或以当前桌面用户运行后重试。'), { details });
  }
  return Object.assign(fail('CREDENTIAL_WRITE_FAILED', 'Windows 凭据管理器操作未完成。'), { details });
}

export async function defaultExecWindowsCredential(requestObj, timeoutMs = 12_000, { spawnImpl = spawn, psExecutable = null } = {}) {
  if (!requestObj || requestObj.target !== ANTIGRAVITY_WINDOWS_TARGET) {
    throw fail('CREDENTIAL_WRITE_FAILED', 'Windows 凭据目标名称不在允许范围内。');
  }
  const executable = psExecutable || resolvePowerShellExecutable();
  const requestPayload = JSON.stringify(requestObj);

  const attempt1 = await runWindowsPowerShellScriptOnce({
    psExecutable: executable,
    script: buildWindowsPowerShellScript(),
    requestPayload,
    timeoutMs,
    engine: 'reflection_emit',
    spawnImpl,
  });
  if (attempt1.ok) return attempt1.result;

  const shouldFallbackToCSharp = !Number.isInteger(attempt1.win32Code)
    && !['TIMEOUT', 'SPAWN_ERROR', 'CAPACITY', 'TOO_LARGE', 'INVALID_TARGET', 'INVALID_OP', 'EMPTY_REQUEST'].includes(attempt1.reason);

  if (shouldFallbackToCSharp) {
    const attempt2 = await runWindowsPowerShellScriptOnce({
      psExecutable: executable,
      script: buildWindowsCSharpPowerShellScript(),
      requestPayload,
      timeoutMs,
      engine: 'csharp_add_type',
      spawnImpl,
    });
    if (attempt2.ok) return attempt2.result;
    throw buildWindowsExecFailureError(attempt2);
  }

  throw buildWindowsExecFailureError(attempt1);
}

function decodeJwtEmailHint(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const payload = JSON.parse(Buffer.from(normalized + '='.repeat(pad), 'base64').toString('utf8'));
    return cleanText(payload?.email || '', 160) || null;
  } catch {
    return null;
  }
}

export function readAntigravityActiveHints({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
} = {}) {
  const geminiDir = path.join(homeDir, '.gemini');
  const activePath = path.join(geminiDir, 'antigravity', 'active-account.json');
  const activeHint = { accountId: null, email: null, appStorageEmail: null };

  if (existsSync(activePath)) {
    try {
      const activeObj = JSON.parse(readFileSync(activePath, 'utf8'));
      const em = cleanText(activeObj?.email || '', 160);
      activeHint.accountId = cleanText(activeObj?.accountId || '', 64) || null;
      if (em && em.includes('@')) activeHint.email = em;
    } catch {}
  }

  const appStorageCandidates = isWindowsPlatform(platform)
    ? [path.join(appDataDir, 'Antigravity', 'app_storage.json')]
    : platform === 'darwin'
      ? [path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')]
      : [path.join(homeDir, '.config', 'Antigravity', 'app_storage.json')];

  for (const appStoragePath of appStorageCandidates) {
    if (!existsSync(appStoragePath)) continue;
    try {
      const appStorage = JSON.parse(readFileSync(appStoragePath, 'utf8'));
      const em = cleanText(appStorage?.['agy.onboarding.lastLoginUsername'] || '', 160);
      if (em && em.includes('@')) {
        activeHint.appStorageEmail = em;
        break;
      }
    } catch {}
  }

  const googleAccountsPath = path.join(geminiDir, 'google_accounts.json');
  if (!activeHint.email && existsSync(googleAccountsPath)) {
    try {
      const gaObj = JSON.parse(readFileSync(googleAccountsPath, 'utf8'));
      const activeEmail = cleanText(gaObj?.active || '', 160);
      if (activeEmail && activeEmail.includes('@')) activeHint.email = activeEmail;
    } catch {}
  }

  return {
    accountId: activeHint.accountId,
    email: activeHint.email,
    appStorageEmail: activeHint.appStorageEmail,
    activeHintEmail: activeHint.appStorageEmail || activeHint.email || null,
  };
}

export async function readAntigravityCredential({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
  execWindowsCred = defaultExecWindowsCredential,
} = {}) {
  const geminiDir = path.join(homeDir, '.gemini');
  const fallbackPath = path.join(geminiDir, 'jetski-standalone-oauth-token');
  const cliPath = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const activeHint = readAntigravityActiveHints({ platform, homeDir, appDataDir });

  let parsed = null;
  let source = null;

  if (isWindowsPlatform(platform)) {
    try {
      const res = await execWindowsCred({ operation: 'read', target: ANTIGRAVITY_WINDOWS_TARGET });
      if (res?.ok && res.found && typeof res.valueB64 === 'string') {
        const secret = Buffer.from(res.valueB64, 'base64').toString('utf8');
        parsed = parseAntigravityCredentialJson(secret);
        if (parsed) source = 'windows-credential';
      }
    } catch {
      // Fall through to standalone fallback file.
    }
  }

  if (!parsed && existsSync(fallbackPath)) {
    try {
      parsed = parseAntigravityCredentialJson(readFileSync(fallbackPath, 'utf8'));
      if (parsed) source = 'fallback-file';
    } catch {}
  }

  if (!parsed && existsSync(cliPath)) {
    try {
      parsed = parseAntigravityCredentialJson(readFileSync(cliPath, 'utf8'));
      if (parsed) source = 'cli-file';
    } catch {}
  }

  if (!parsed) {
    return {
      found: false,
      source: null,
      accountId: activeHint.accountId,
      email: activeHint.email || activeHint.appStorageEmail || null,
      activeHintEmail: activeHint.activeHintEmail,
    };
  }

  return {
    found: true,
    source,
    ...parsed,
    email: parsed.idTokenEmail || decodeJwtEmailHint(parsed.idToken) || activeHint.email || activeHint.appStorageEmail || null,
    activeHintEmail: activeHint.activeHintEmail,
    accountId: activeHint.accountId || null,
  };
}

function resolveAppDataDir(homeDir, appDataDir) {
  if (typeof appDataDir === 'string' && appDataDir) return appDataDir;
  if (homeDir === os.homedir() && process.env.APPDATA) return process.env.APPDATA;
  return path.join(homeDir, 'AppData', 'Roaming');
}

function resolveAntigravityAppDataDir({ platform = process.platform, homeDir = os.homedir(), appDataDir = null } = {}) {
  if (isWindowsPlatform(platform)) {
    return path.join(resolveAppDataDir(homeDir, appDataDir), 'Antigravity');
  }
  if (platform === 'darwin' || platform === 'macos') {
    return path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  }
  return path.join(homeDir, '.config', 'Antigravity');
}

function resolveAppStoragePath({ platform = process.platform, homeDir = os.homedir(), appDataDir = null } = {}) {
  return path.join(resolveAntigravityAppDataDir({ platform, homeDir, appDataDir }), 'app_storage.json');
}

const DEVICE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_HEX64_RE = /^[0-9a-f]{64}$/i;
const DEVICE_SQM_RE = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/i;
const DEVICE_MEDIA_SALT_RE = /^[0-9A-F]{32}$/;

function generateMediaDeviceIdSalt() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function deriveLegacyMediaDeviceIdSalt(installationId, machineId) {
  return crypto.createHash('sha256')
    .update(`${installationId}:${machineId}:media-salt`)
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
}

/**
 * Generates an isolated per-account telemetry & installation identity set for Antigravity IDE.
 */
export function generateDeviceIdentity() {
  return Object.freeze({
    installationId: crypto.randomUUID().toLowerCase(),
    machineId: crypto.randomBytes(32).toString('hex'),
    macMachineId: crypto.randomBytes(32).toString('hex'),
    devDeviceId: crypto.randomUUID().toLowerCase(),
    sqmId: `{${crypto.randomUUID().toUpperCase()}}`,
    mediaDeviceIdSalt: generateMediaDeviceIdSalt(),
  });
}

/**
 * Validates and normalizes a persisted per-account deviceIdentity object, or returns null when incomplete.
 */
export function normalizeDeviceIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const installationId = typeof raw.installationId === 'string' ? raw.installationId.trim().toLowerCase() : '';
  const machineId = typeof raw.machineId === 'string' ? raw.machineId.trim().toLowerCase() : '';
  const macMachineId = typeof raw.macMachineId === 'string' ? raw.macMachineId.trim().toLowerCase() : '';
  const devDeviceId = typeof raw.devDeviceId === 'string' ? raw.devDeviceId.trim().toLowerCase() : '';
  const sqmRaw = typeof raw.sqmId === 'string' ? raw.sqmId.trim().toUpperCase() : '';
  const saltRaw = typeof raw.mediaDeviceIdSalt === 'string' ? raw.mediaDeviceIdSalt.trim().toUpperCase() : '';
  if (!DEVICE_UUID_RE.test(installationId)
      || !DEVICE_HEX64_RE.test(machineId)
      || !DEVICE_HEX64_RE.test(macMachineId)
      || !DEVICE_UUID_RE.test(devDeviceId)
      || !DEVICE_SQM_RE.test(sqmRaw)) {
    return null;
  }
  const mediaDeviceIdSalt = DEVICE_MEDIA_SALT_RE.test(saltRaw)
    ? saltRaw
    : deriveLegacyMediaDeviceIdSalt(installationId, machineId);
  return Object.freeze({
    installationId,
    machineId,
    macMachineId,
    devDeviceId,
    sqmId: sqmRaw,
    mediaDeviceIdSalt,
  });
}

/**
 * Atomically syncs an account's persistent deviceIdentity to Antigravity's installation_id,
 * machineid, User/globalStorage/storage.json telemetry.* keys, and Preferences electron.media.device_id_salt
 * while preserving all other settings.
 */
export function syncAntigravityDeviceIdentity(deviceIdentity, {
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = null,
} = {}) {
  const normalized = normalizeDeviceIdentity(deviceIdentity) || generateDeviceIdentity();
  const installationIdPath = path.join(homeDir, '.gemini', 'antigravity', 'installation_id');
  atomicWriteText(installationIdPath, `${normalized.installationId}\n`);

  const antigravityDir = resolveAntigravityAppDataDir({ platform, homeDir, appDataDir });
  const machineIdPath = path.join(antigravityDir, 'machineid');
  atomicWriteText(machineIdPath, normalized.devDeviceId);

  const storageJsonPath = path.join(antigravityDir, 'User', 'globalStorage', 'storage.json');
  let storageObj = {};
  if (existsSync(storageJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(storageJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        storageObj = { ...parsed };
      }
    } catch {
      storageObj = {};
    }
  }
  storageObj['telemetry.machineId'] = normalized.machineId;
  storageObj['telemetry.macMachineId'] = normalized.macMachineId;
  storageObj['telemetry.devDeviceId'] = normalized.devDeviceId;
  storageObj['telemetry.sqmId'] = normalized.sqmId;
  atomicWriteText(storageJsonPath, JSON.stringify(storageObj, null, 2));

  const prefsPath = path.join(antigravityDir, 'Preferences');
  let prefsObj = {};
  let canWritePrefs = true;
  if (existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(prefsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prefsObj = { ...parsed };
      } else {
        canWritePrefs = false;
      }
    } catch {
      canWritePrefs = false;
    }
  }
  if (canWritePrefs) {
    const prevElectron = prefsObj.electron && typeof prefsObj.electron === 'object' && !Array.isArray(prefsObj.electron)
      ? prefsObj.electron
      : {};
    const prevMedia = prevElectron.media && typeof prevElectron.media === 'object' && !Array.isArray(prevElectron.media)
      ? prevElectron.media
      : {};
    prefsObj.electron = {
      ...prevElectron,
      media: {
        ...prevMedia,
        device_id_salt: normalized.mediaDeviceIdSalt,
      },
    };
    atomicWriteText(prefsPath, JSON.stringify(prefsObj));
  }

  return normalized;
}

export async function writeAntigravityCredential({
  accessToken = '',
  refreshToken = '',
  idToken = null,
  expiry = null,
  email = null,
  accountId = null,
  syncCli = false,
} = {}, {
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = null,
  execWindowsCred = defaultExecWindowsCredential,
  now = Date.now,
  retryDelayMs = 200,
} = {}) {
  let payloadJson = buildAntigravityCredentialJson({ accessToken, refreshToken, idToken, expiry, email });
  const byteLength = Buffer.byteLength(payloadJson, 'utf8');
  if (byteLength > MAX_WINDOWS_CREDENTIAL_BYTES) {
    throw fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', `Antigravity 凭据体积 (${byteLength} 字节) 超出 Windows 凭据管理器上限 (2560 字节)。`);
  }

  const isCapacityErr = err => err?.code === 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'
    || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(String(err?.message || ''));
  const isCompactRetryableWinErr = err => isCapacityErr(err)
    || err?.details?.nativeCode === 87
    || err?.details?.nativeCode === 1783
    || err?.nativeCode === 87
    || err?.nativeCode === 1783;

  const writtenTargets = [];
  if (isWindowsPlatform(platform)) {
    const boundedRetryDelayMs = Math.max(0, Math.min(2000, Number(retryDelayMs) || 0));
    const attemptWindowsWriteOnce = async candidateJson => {
      const res = await execWindowsCred({
        operation: 'write',
        target: ANTIGRAVITY_WINDOWS_TARGET,
        userName: ANTIGRAVITY_WINDOWS_USERNAME,
        valueB64: Buffer.from(candidateJson, 'utf8').toString('base64'),
      });
      if (!res?.ok) {
        if (res?.errorCode === 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY' || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(String(res?.error || ''))) {
          const capErr = fail('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY', 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY');
          if (res?.details) capErr.details = res.details;
          throw capErr;
        }
        const credErr = fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据失败，请重试。');
        if (res?.details) credErr.details = res.details;
        throw credErr;
      }
    };
    const attemptWindowsWrite = async candidateJson => {
      try {
        await attemptWindowsWriteOnce(candidateJson);
      } catch (err) {
        if (isCompactRetryableWinErr(err)) throw err;
        if (boundedRetryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, boundedRetryDelayMs));
        }
        try {
          await attemptWindowsWriteOnce(candidateJson);
        } catch (retryErr) {
          if (isCompactRetryableWinErr(retryErr) || retryErr?.code === 'CREDENTIAL_WRITE_FAILED') throw retryErr;
          const credErr = fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据失败，请重试。');
          if (retryErr?.details) credErr.details = retryErr.details;
          throw credErr;
        }
      }
    };

    try {
      await attemptWindowsWrite(payloadJson);
    } catch (err) {
      if (isCompactRetryableWinErr(err) && typeof idToken === 'string' && idToken.trim()) {
        const compactJson = buildAntigravityCredentialJson({
          accessToken,
          refreshToken,
          idToken,
          expiry,
          email,
          omitIdToken: true,
        });
        if (Buffer.byteLength(compactJson, 'utf8') <= MAX_WINDOWS_CREDENTIAL_BYTES) {
          try {
            await attemptWindowsWrite(compactJson);
            payloadJson = compactJson;
          } catch (retryErr) {
            if (isCapacityErr(retryErr)) {
              const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
              if (retryErr?.details) capErr.details = retryErr.details;
              throw capErr;
            }
            throw retryErr;
          }
        } else {
          const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
          if (err?.details) capErr.details = err.details;
          throw capErr;
        }
      } else if (isCapacityErr(err)) {
        const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
        if (err?.details) capErr.details = err.details;
        throw capErr;
      } else {
        throw err;
      }
    }
    writtenTargets.push('windows-credential');
  }

  const geminiDir = path.join(homeDir, '.gemini');
  const fallbackPath = path.join(geminiDir, 'jetski-standalone-oauth-token');
  atomicWriteText(fallbackPath, payloadJson);
  writtenTargets.push('fallback-file');

  const rootOauthPath = path.join(geminiDir, 'antigravity-oauth-token');
  if (existsSync(rootOauthPath)) {
    atomicWriteText(rootOauthPath, payloadJson);
    writtenTargets.push('root-oauth-file');
  }

  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const cliOauthPath = path.join(cliDir, 'antigravity-oauth-token');
  if (syncCli || existsSync(cliDir) || existsSync(cliOauthPath)) {
    atomicWriteText(cliOauthPath, payloadJson);
    writtenTargets.push('cli-file');
  }

  const cleanEmail = cleanText(email || '', 160);
  const activeAccount = {
    version: 1,
    accountId: cleanText(accountId || '', 64) || 'main',
    email: cleanEmail || '',
    source: 'dingtu',
    switchedAt: typeof now === 'function' ? now() : now,
  };
  atomicWriteText(path.join(geminiDir, 'antigravity', 'active-account.json'), JSON.stringify(activeAccount, null, 2));
  writtenTargets.push('active-account');

  if (cleanEmail && cleanEmail.includes('@')) {
    const appStoragePath = resolveAppStoragePath({ platform, homeDir, appDataDir });
    if (existsSync(appStoragePath)) {
      try {
        const parsed = JSON.parse(readFileSync(appStoragePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsed['agy.onboarding.lastLoginUsername'] = cleanEmail;
          atomicWriteText(appStoragePath, JSON.stringify(parsed, null, 2));
          writtenTargets.push('app-storage');
        }
      } catch {
        // Ignore malformed external app_storage.json without breaking credential switch.
      }
    }
  }

  return Object.freeze({
    ok: true,
    writtenTargets: Object.freeze(writtenTargets),
  });
}
