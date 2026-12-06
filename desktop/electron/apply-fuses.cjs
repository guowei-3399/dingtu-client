const fs = require('node:fs');
const path = require('node:path');

const FUSE_DISABLE = 0x30; // ASCII '0'
const FUSE_VERSION_V1 = 1;
const FUSE_V1_OPTIONS = Object.freeze({
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
});

function loadFusesLib(overrideImpl = null) {
  if (overrideImpl && typeof overrideImpl.flipFuses === 'function' && typeof overrideImpl.getCurrentFuseWire === 'function') {
    return overrideImpl;
  }
  return require('@electron/fuses');
}

const SECURITY_FUSE_CONFIG = Object.freeze({
  version: FUSE_VERSION_V1,
  [FUSE_V1_OPTIONS.RunAsNode]: false,
  [FUSE_V1_OPTIONS.EnableNodeOptionsEnvironmentVariable]: false,
  [FUSE_V1_OPTIONS.EnableNodeCliInspectArguments]: false,
});

function resolveTargetBinaryPath(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const productFilename = packager?.appInfo?.productFilename || '定途';
  if (electronPlatformName === 'win32') {
    return path.join(appOutDir, `${productFilename}.exe`);
  }
  if (electronPlatformName === 'darwin') {
    return path.join(appOutDir, `${productFilename}.app`);
  }
  const execName = packager?.executableName || productFilename;
  return path.join(appOutDir, execName);
}

async function applySecurityFuses(targetPath, { resetAdHocDarwinSignature = process.platform === 'darwin', fusesImpl = null } = {}) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    throw new Error(`[fuses] Target Electron binary/bundle does not exist: ${targetPath}`);
  }
  const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options } = loadFusesLib(fusesImpl);
  const opts = FuseV1Options || FUSE_V1_OPTIONS;
  const ver = FuseVersion?.V1 ?? FUSE_VERSION_V1;
  await flipFuses(targetPath, {
    version: ver,
    [opts.RunAsNode]: false,
    [opts.EnableNodeOptionsEnvironmentVariable]: false,
    [opts.EnableNodeCliInspectArguments]: false,
    resetAdHocDarwinSignature: Boolean(resetAdHocDarwinSignature),
  });
  const wire = await getCurrentFuseWire(targetPath);
  const requiredDisabled = [
    ['RunAsNode', opts.RunAsNode],
    ['EnableNodeOptionsEnvironmentVariable', opts.EnableNodeOptionsEnvironmentVariable],
    ['EnableNodeCliInspectArguments', opts.EnableNodeCliInspectArguments],
  ];
  for (const [label, key] of requiredDisabled) {
    if (wire[key] !== FUSE_DISABLE) {
      throw new Error(`[fuses] Verification failed: ${label} expected DISABLE (0x30), got ${wire[key]}`);
    }
  }
  return { targetPath, version: wire.version, verifiedDisabled: requiredDisabled.map(([l]) => l) };
}

async function afterPack(context) {
  const targetPath = resolveTargetBinaryPath(context);
  const resetSig = context.electronPlatformName === 'darwin' && process.platform === 'darwin';
  const result = await applySecurityFuses(targetPath, { resetAdHocDarwinSignature: resetSig });
  console.log(`[fuses] Hardened & verified (${context.electronPlatformName}): ${path.basename(result.targetPath)} -> disabled [${result.verifiedDisabled.join(', ')}]`);
  return result;
}

afterPack.applySecurityFuses = applySecurityFuses;
afterPack.SECURITY_FUSE_CONFIG = SECURITY_FUSE_CONFIG;
afterPack.resolveTargetBinaryPath = resolveTargetBinaryPath;
module.exports = afterPack;

if (require.main === module) {
  const targetArg = process.argv[2];
  if (!targetArg) {
    console.error('Usage: node apply-fuses.cjs <path-to-electron-exe-or-app>');
    process.exit(2);
  }
  applySecurityFuses(path.resolve(targetArg), { resetAdHocDarwinSignature: process.platform === 'darwin' })
    .then(res => console.log(JSON.stringify({ ok: true, ...res })))
    .catch(err => {
      console.error(err?.message || String(err));
      process.exit(1);
    });
}
