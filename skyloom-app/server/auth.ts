import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number }) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const b64u = (b: Buffer) => b.toString('base64url');

/** `scrypt$<salt>$<hash>` (base64url). Used so the password itself never has to sit in an environment variable. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${b64u(salt)}$${b64u(hash)}`;
}
async function checkHash(password: string, stored: string): Promise<boolean> {
  const [kind, s, h] = stored.split('$');
  if (kind !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'base64url');
  const got = await scrypt(password, Buffer.from(s, 'base64url'), want.length, SCRYPT);
  return want.length === got.length && timingSafeEqual(want, got);
}
/** Equal-length digests make the comparison constant-time regardless of the inputs' lengths. */
function safeEqual(a: string, b: string, key: Buffer): boolean {
  const da = createHmac('sha256', key).update(a).digest();
  const db = createHmac('sha256', key).update(b).digest();
  return timingSafeEqual(da, db);
}

/** What a successful reset persists: the new scrypt hash plus a fingerprint of the spent token (never the token itself). */
export interface PasswordResetRecord {
  passwordHash: string;
  consumedResetTokenFingerprint: string;
}

/** SHA-256 of a reset token, hex. Stored after use so the same token stays dead across restarts. */
export const resetTokenFingerprint = (token: string): string => createHash('sha256').update(token).digest('hex');

export interface AuthConfig {
  user: string;
  /** Preferred: output of hashPassword(). A hash persisted by an earlier reset overrides the env one (see main.ts). */
  passwordHash?: string;
  /** Fallback for quick setups. */
  password?: string;
  /** At least 32 characters. Signs session cookies. */
  secret: string;
  /** One-time password-reset token (SKYLOOM_RESET_TOKEN), at least 32 characters. Unset disables reset. */
  resetToken?: string;
  /** Fingerprint of a reset token already spent in an earlier run; presenting that token again is refused. */
  consumedResetTokenFingerprint?: string;
  /** Persists a successful reset (hash + spent-token fingerprint) before it takes effect. Required with resetToken. */
  onPasswordReset?: (record: PasswordResetRecord) => Promise<void>;
  sessionTtlMs?: number;
  now?: () => number;
}

export type ResetResult = { ok: true } | { ok: false; reason: 'disabled' | 'invalid-token' | 'weak-password' };

export function createAuth(c: AuthConfig) {
  if (c.secret.length < 32) throw new Error('SKYLOOM_SECRET must be at least 32 characters.');
  if (!c.passwordHash && !c.password) throw new Error('Set SKYLOOM_PASSWORD_HASH (or SKYLOOM_PASSWORD).');
  if (c.resetToken !== undefined && c.resetToken.length < 32) throw new Error('SKYLOOM_RESET_TOKEN must be at least 32 characters.');
  // Without persistence a reset would only live in memory: the old password and the
  // spent token would both come back on restart. Refuse that configuration outright.
  if (c.resetToken && !c.onPasswordReset) throw new Error('Password reset needs a persistence callback.');
  const now = c.now ?? Date.now;
  const ttl = c.sessionTtlMs ?? 7 * 24 * 3600_000;
  const key = createHmac('sha256', c.secret).update('skyloom-session-v1').digest();
  let currentHash = c.passwordHash;
  let currentPlain = c.passwordHash ? undefined : c.password;
  let consumedFingerprint = c.consumedResetTokenFingerprint;
  let resetting = false;
  // Sessions carry a fingerprint of the current credential, so changing the password
  // (reset, or a new env hash on restart) invalidates every cookie issued before it.
  const credentialVersion = () => createHmac('sha256', key).update(currentHash ?? currentPlain ?? '').digest('hex').slice(0, 16);
  const sign = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url');
  return {
    async checkLogin(user: string, password: string): Promise<boolean> {
      // Both checks always run, so timing does not reveal whether the user name was right.
      const userOk = safeEqual(user, c.user, key);
      const passOk = currentHash ? await checkHash(password, currentHash) : safeEqual(password, currentPlain!, key);
      return userOk && passOk;
    },
    newSession(): { token: string; maxAgeSec: number } {
      const exp = String(now() + ttl);
      const payload = `${exp}.${credentialVersion()}`;
      return { token: `${payload}.${sign(payload)}`, maxAgeSec: Math.floor(ttl / 1000) };
    },
    checkSession(token: string | undefined): boolean {
      if (!token) return false;
      const [exp, version, mac] = token.split('.');
      if (!exp || !version || !mac || !/^\d{10,16}$/.test(exp)) return false;
      if (!safeEqual(version, credentialVersion(), key)) return false;
      const want = Buffer.from(sign(`${exp}.${version}`)), got = Buffer.from(mac);
      return want.length === got.length && timingSafeEqual(want, got) && Number(exp) > now();
    },
    get resetEnabled(): boolean { return Boolean(c.resetToken); },
    /**
     * Spend the one-time token to set a new password. The new hash and the spent-token
     * fingerprint are persisted first; only then does the in-memory credential change,
     * so a failed write leaves the old password and the unspent token untouched.
     * Nothing here logs the token or the password.
     */
    async resetPassword(token: string, newPassword: string): Promise<ResetResult> {
      if (!c.resetToken) return { ok: false, reason: 'disabled' };
      // Password rules first: a weak password must not consume the token, and answering
      // it before the token check keeps this from becoming a token-validity oracle.
      if (newPassword.length < 10 || newPassword.length > 500) return { ok: false, reason: 'weak-password' };
      const fingerprint = resetTokenFingerprint(token);
      const tokenOk = safeEqual(token, c.resetToken, key);
      const unspent = !consumedFingerprint || !safeEqual(fingerprint, consumedFingerprint, key);
      if (!tokenOk || !unspent || resetting) return { ok: false, reason: 'invalid-token' };
      resetting = true; // set synchronously after the checks: a parallel call with the same token loses
      try {
        const passwordHash = await hashPassword(newPassword);
        await c.onPasswordReset!({ passwordHash, consumedResetTokenFingerprint: fingerprint });
        currentHash = passwordHash;
        currentPlain = undefined;
        consumedFingerprint = fingerprint;
        return { ok: true };
      } finally {
        resetting = false;
      }
    },
  };
}

/** Counts failed logins per client; after `max` failures within `windowMs` further attempts are refused until the window ends. */
export function createLimiter(max = 8, windowMs = 15 * 60_000, now: () => number = Date.now) {
  const hits = new Map<string, { n: number; reset: number }>();
  return {
    blocked(id: string): boolean {
      const h = hits.get(id);
      if (!h) return false;
      if (h.reset <= now()) { hits.delete(id); return false; }
      return h.n >= max;
    },
    fail(id: string): void {
      const h = hits.get(id);
      if (!h || h.reset <= now()) hits.set(id, { n: 1, reset: now() + windowMs });
      else h.n++;
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= now()) hits.delete(k);
    },
    ok(id: string): void { hits.delete(id); },
  };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
