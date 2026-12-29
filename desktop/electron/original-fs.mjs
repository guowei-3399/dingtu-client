import nodeFs from 'node:fs';
import { createRequire } from 'node:module';

const requireFromHere = createRequire(import.meta.url);

let resolvedFs = nodeFs;
let originalFsLoaded = false;

try {
  const orig = requireFromHere('original-fs');
  if (orig && typeof orig.lstatSync === 'function' && typeof orig.readFileSync === 'function') {
    resolvedFs = orig;
    originalFsLoaded = true;
  }
} catch {
  resolvedFs = nodeFs;
  originalFsLoaded = false;
}

export const originalFs = resolvedFs;

export function isOriginalFsActive() {
  return originalFsLoaded;
}

export function getOriginalFs() {
  return resolvedFs;
}

export default resolvedFs;
