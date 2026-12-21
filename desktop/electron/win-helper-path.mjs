import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const WIN_HELPER_FILENAME = 'dingtu-win-helper.exe';

/**
 * Resolves the precompiled `dingtu-win-helper.exe` binary across packaged builds
 * (`resources/win-helpers/dingtu-win-helper.exe`) and local dev checkouts
 * (`runtime/win-helpers/dingtu-win-helper.exe`). Returns null on non-Windows.
 */
export function resolveWinHelperPath({
  platform = process.platform,
  isPackaged = null,
  resourcesPath = process.resourcesPath,
  env = process.env,
  exists = existsSync,
  allowMissing = false,
} = {}) {
  if (platform !== 'win32') return null;

  const envOverride = typeof env?.DINGTU_WIN_HELPER_PATH === 'string'
    ? env.DINGTU_WIN_HELPER_PATH.trim()
    : '';
  if (envOverride && (exists(envOverride) || allowMissing)) {
    return envOverride;
  }

  const packagedCandidate = typeof resourcesPath === 'string' && resourcesPath.trim()
    ? path.join(resourcesPath.trim(), 'win-helpers', WIN_HELPER_FILENAME)
    : null;
  const devCandidate = path.resolve(here, '..', 'runtime', 'win-helpers', WIN_HELPER_FILENAME);

  if (packagedCandidate && (isPackaged === true || exists(packagedCandidate))) {
    if (exists(packagedCandidate) || allowMissing) {
      return packagedCandidate;
    }
  }

  if (exists(devCandidate)) {
    return devCandidate;
  }

  if (allowMissing) {
    return isPackaged === true && packagedCandidate ? packagedCandidate : devCandidate;
  }

  return null;
}
