import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PasswordResetRecord } from './auth.ts';

/**
 * The container cannot rewrite its own .env, so a password set through the reset
 * page lives in the writable data volume instead: `$DATA_DIR/config/auth-override.json`
 * (mode 0600), holding only the scrypt hash and the spent reset token's SHA-256
 * fingerprint. On startup it is checked before SKYLOOM_PASSWORD_HASH, so the reset
 * password survives restarts and redeploys as long as the volume does. Deleting the
 * file (and restarting) falls back to the env hash.
 */
export const authOverridePath = (dataDir: string): string => join(dataDir, 'config', 'auth-override.json');

export async function loadAuthOverride(dataDir: string): Promise<PasswordResetRecord | undefined> {
  let raw: string;
  try {
    raw = await readFile(authOverridePath(dataDir), 'utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return undefined;
    throw e;
  }
  // Fail closed: a corrupt override must stop startup, never silently resurrect the
  // old env password. The error names the file only, never its contents.
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new Error('config/auth-override.json is not valid JSON; fix or delete it to start.'); }
  const r = v as Partial<PasswordResetRecord> | null;
  if (!r || typeof r.passwordHash !== 'string' || !r.passwordHash.startsWith('scrypt$')
    || typeof r.consumedResetTokenFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(r.consumedResetTokenFingerprint)) {
    throw new Error('config/auth-override.json has an unexpected shape; fix or delete it to start.');
  }
  return { passwordHash: r.passwordHash, consumedResetTokenFingerprint: r.consumedResetTokenFingerprint };
}

/** Write-then-rename with a unique temp name, so a crash never leaves a half-written credential file. */
export async function saveAuthOverride(dataDir: string, record: PasswordResetRecord): Promise<void> {
  const dir = join(dataDir, 'config');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = authOverridePath(dataDir);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, file);
    await chmod(file, 0o600); // rename keeps the temp file's mode; enforce it even if umask interfered
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}
