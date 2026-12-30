import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createAuth } from './auth.ts';
import { createWebServer } from './app.ts';
import { loadAuthOverride, saveAuthOverride } from './passwordStore.ts';

const env = process.env;
const secret = env.SKYLOOM_SECRET ?? '';
const dataDir = resolve(env.DATA_DIR ?? './data');
const staticDir = resolve(env.STATIC_DIR ?? join(dirname(process.argv[1] ?? '.'), '..', 'renderer'));
const port = Number(env.PORT ?? 3000);

async function main(): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  // A password set through the one-time reset page lives in the data volume and wins
  // over SKYLOOM_PASSWORD_HASH; its spent-token fingerprint keeps that token dead.
  const override = await loadAuthOverride(dataDir);
  let auth: ReturnType<typeof createAuth>;
  try {
    auth = createAuth({
      user: env.SKYLOOM_USER ?? 'admin',
      ...(override ? { passwordHash: override.passwordHash }
        : env.SKYLOOM_PASSWORD_HASH ? { passwordHash: env.SKYLOOM_PASSWORD_HASH }
        : env.SKYLOOM_PASSWORD ? { password: env.SKYLOOM_PASSWORD } : {}),
      secret,
      ...(env.SKYLOOM_RESET_TOKEN ? { resetToken: env.SKYLOOM_RESET_TOKEN } : {}),
      ...(override ? { consumedResetTokenFingerprint: override.consumedResetTokenFingerprint } : {}),
      onPasswordReset: (record) => saveAuthOverride(dataDir, record),
    });
  } catch (e) {
    console.error(`Cannot start: ${(e as Error).message}`);
    process.exit(1);
  }
  if (override) console.log('Using the password set via reset (config/auth-override.json), not SKYLOOM_PASSWORD_HASH.');
  if (auth.resetEnabled) console.log('Password reset is enabled with a one-time token (SKYLOOM_RESET_TOKEN).');
  const { server, service } = createWebServer({ dataDir, staticDir, auth, secret });
  await service.start(); // recover the durable queue + spend ledger before serving
  server.listen(port, '0.0.0.0', () => console.log(`Skyloom web listening on :${port} (data: ${dataDir})`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
main().catch((e: Error) => { console.error(`Cannot start: ${e.message}`); process.exit(1); });
