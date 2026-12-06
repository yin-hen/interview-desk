import fs from 'node:fs/promises';
import path from 'node:path';

export function sameFilesystemPath(left, right) {
  const a = path.resolve(String(left || ''));
  const b = path.resolve(String(right || ''));
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export async function canonicalManagedDirectory(directory) {
  const expected = path.resolve(String(directory || ''));
  try {
    const real = await fs.realpath(expected);
    if (!sameFilesystemPath(real, expected)) return null;
    const stats = await fs.stat(real);
    return stats.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export async function canonicalManagedFile(filePath, directory) {
  const realDirectory = await canonicalManagedDirectory(directory);
  if (!realDirectory) return null;
  const candidate = path.resolve(String(filePath || ''));
  if (!sameFilesystemPath(path.dirname(candidate), realDirectory)) return null;
  try {
    const linkInfo = await fs.lstat(candidate);
    if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) return null;
    const realPath = await fs.realpath(candidate);
    if (!sameFilesystemPath(path.dirname(realPath), realDirectory)) return null;
    const stats = await fs.stat(realPath);
    return stats.isFile() ? { path: candidate, realPath, stats } : null;
  } catch {
    return null;
  }
}
