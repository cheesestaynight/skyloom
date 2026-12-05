import { app, BrowserWindow, ipcMain, safeStorage, shell } from 'electron';
import { join } from 'node:path';
import { SkyloomService } from '../src/service.ts';
import type { AppInfo, BatchRequest, DraftRequest, LibraryAssetPatch, ProviderInput, QueueJob, ScheduleInput, ScheduleUpdate } from '../src/shared/api.ts';
import { runToFolder } from './batchRun.ts';
import { listHistory, readFirstFrame, runDir } from './history.ts';
import { encryptedKeyStore, jsonConfigStore, jsonLedgerStore, jsonLibraryStore, jsonPendingStore, jsonQueueStore, jsonScheduleStore } from './stores.ts';
import type { Cipher } from './stores.ts';

const cipher: Cipher = {
  // On Linux without a keyring Electron falls back to "basic_text" (a hard-coded key): treat that as unavailable.
  available: () => safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text'),
  encrypt: (s) => safeStorage.encryptString(s),
  decrypt: (b) => safeStorage.decryptString(b),
};

let win: BrowserWindow | undefined;
let service: SkyloomService;

function wire(): void {
  ipcMain.handle('info', (): AppInfo => ({ mode: 'desktop', secureKeys: cipher.available() }));
  ipcMain.handle('providers:list', () => service.listProviders());
  ipcMain.handle('providers:save', (_e, p: ProviderInput) => service.saveProvider(p));
  ipcMain.handle('providers:remove', (_e, id: string) => service.removeProvider(String(id)));
  ipcMain.handle('batch:estimate', (_e, r: BatchRequest) => service.estimate(r));
  ipcMain.handle('batch:draft', (_e, r: DraftRequest) => service.draftBatch(r));
  ipcMain.handle('batch:run', (_e, r: BatchRequest) => service.run(r));
  ipcMain.handle('batch:enqueue', (_e, r: BatchRequest) => service.enqueue(r));
  ipcMain.handle('batch:queue', () => service.listQueue());
  ipcMain.handle('webhooks:list', () => service.listWebhooks());
  ipcMain.handle('webhooks:rotate', (_e, id: string) => service.rotateWebhookToken(String(id)));
  ipcMain.handle('pending:list', () => service.listPending());
  ipcMain.handle('pending:approve', (_e, id: string) => service.approvePending(String(id)));
  ipcMain.handle('pending:reject', (_e, id: string) => service.rejectPending(String(id)));
  ipcMain.handle('schedules:list', () => service.listSchedules());
  ipcMain.handle('schedules:create', (_e, input: ScheduleInput) => service.createSchedule(input));
  ipcMain.handle('schedules:update', (_e, id: string, update: ScheduleUpdate) => service.updateSchedule(String(id), update));
  ipcMain.handle('schedules:delete', (_e, id: string) => service.deleteSchedule(String(id)));
  ipcMain.handle('schedules:run-now', (_e, id: string) => service.runScheduleNow(String(id)));
  ipcMain.handle('batch:cancel-job', (_e, id: string) => service.cancelJob(String(id)));
  ipcMain.handle('batch:spend', () => service.spend());
  ipcMain.handle('batch:cancel', () => service.cancel());
  ipcMain.handle('library:list', (_e, q?: Parameters<typeof service.listLibrary>[0]) => service.listLibrary(q));
  ipcMain.handle('library:update', (_e, runId: string, file: string, patch: LibraryAssetPatch) => service.updateLibraryAsset(String(runId), String(file), patch));
  const base = () => join(app.getPath('documents'), 'Skyloom');
  ipcMain.handle('history:list', () => listHistory(base()));
  ipcMain.handle('history:open', async (_e, id: unknown) => {
    const dir = runDir(base(), id);
    if (dir) await shell.openPath(dir);
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 820, minHeight: 600, backgroundColor: '#060914', title: 'Skyloom',
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // The renderer is a local page only: no popups, no navigation away, links open in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://')) void shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const dev = process.env.VITE_DEV_SERVER_URL;
  void (dev ? win.loadURL(dev) : win.loadFile(join(__dirname, '../renderer/index.html')));
}

void app.whenReady().then(() => {
  const dir = app.getPath('userData');
  service = new SkyloomService({
    keys: encryptedKeyStore(dir, cipher),
    config: jsonConfigStore(dir),
    queue: jsonQueueStore(dir),
    ledger: jsonLedgerStore(dir),
    pending: jsonPendingStore(dir),
    schedules: jsonScheduleStore(dir),
    library: jsonLibraryStore(dir),
    historyReader: () => listHistory(join(app.getPath('documents'), 'Skyloom')),
    firstFrameReader: (ref) => readFirstFrame(join(app.getPath('documents'), 'Skyloom'), ref),
    onEvent: (e) => win?.webContents.send('batch:event', e),
    runner: async (job: QueueJob, signal: AbortSignal) => {
      const out = await runToFolder(service, job.request, join(app.getPath('documents'), 'Skyloom'), {}, { jobId: job.id, signal, source: job.source });
      if ('error' in out) return { ok: false, error: out.error };
      return { ok: true, spentMicro: out.spentMicro, cancelled: out.cancelled, outputDir: out.runId, outcome: { ...out, outputDir: out.dir } };
    },
  });
  void service.start(); // recover the durable queue + spend ledger (public methods also start lazily)
  wire();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
