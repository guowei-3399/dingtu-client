import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const electronDir = path.resolve(here, '..');
const repoRoot = path.resolve(electronDir, '..');
const sourcePath = path.join(electronDir, 'native', 'DingtuWinHelper.cs');
const outDir = path.join(repoRoot, 'runtime', 'win-helpers');
const outExe = path.join(outDir, 'dingtu-win-helper.exe');
const markerPath = path.join(outDir, 'dingtu-win-helper.sha256');

const COMPILER_FLAGS = [
  '/nologo',
  '/optimize+',
  '/target:exe',
  '/platform:anycpu',
  '/r:System.Web.Extensions.dll',
  '/r:System.Management.dll',
];

function resolveNetFxCompiler() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidates = [
    path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function buildWinHelpers({ force = process.argv.includes('--force') } = {}) {
  if (process.platform !== 'win32') {
    process.stdout.write(`[build-win-helpers] skip non-win32 platform (${process.platform})\n`);
    return { skipped: true, reason: 'non_win32', exePath: null };
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`Missing helper C# source: ${sourcePath}`);
  }
  const sourceBytes = readFileSync(sourcePath);
  const inputHash = crypto
    .createHash('sha256')
    .update(sourceBytes)
    .update('\0')
    .update(COMPILER_FLAGS.join(' '))
    .digest('hex');

  if (!force && existsSync(outExe) && existsSync(markerPath)) {
    try {
      const prev = JSON.parse(readFileSync(markerPath, 'utf8'));
      const currentBinSha = sha256File(outExe);
      if (prev?.inputSha256 === inputHash && prev?.binarySha256 === currentBinSha) {
        process.stdout.write(`[build-win-helpers] up-to-date ${outExe} (sha256=${currentBinSha})\n`);
        return { skipped: false, cached: true, exePath: outExe, sha256: currentBinSha };
      }
    } catch {}
  }

  const compiler = resolveNetFxCompiler();
  if (!compiler) {
    throw new Error('Could not locate .NET Framework 4.x compiler (v4.0.30319)');
  }

  mkdirSync(outDir, { recursive: true });
  const tmpExe = `${outExe}.${process.pid}.tmp.exe`;
  try { rmSync(tmpExe, { force: true }); } catch {}

  execFileSync(
    compiler,
    [...COMPILER_FLAGS, `/out:${tmpExe}`, sourcePath],
    {
      windowsHide: true,
      timeout: 30_000,
      stdio: 'pipe',
    },
  );
  if (!existsSync(tmpExe)) {
    throw new Error(`Compiler completed without producing ${tmpExe}`);
  }
  renameSync(tmpExe, outExe);
  const binarySha256 = sha256File(outExe);
  writeFileSync(
    markerPath,
    `${JSON.stringify({ inputSha256: inputHash, binarySha256, builtAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  process.stdout.write(`[build-win-helpers] built ${outExe} (sha256=${binarySha256})\n`);
  return { skipped: false, cached: false, exePath: outExe, sha256: binarySha256 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  buildWinHelpers();
}
