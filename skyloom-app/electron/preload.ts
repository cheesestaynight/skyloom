import { contextBridge, ipcRenderer } from 'electron';
import type { QueueEvent } from 'skyloom-core';
import type { SkyloomApi } from '../src/shared/api.ts';

// Exposes a fixed set of calls. No generic ipcRenderer, no Node, and no way to read a key back.
const api: SkyloomApi = {
  info: () => ipcRenderer.invoke('info'),
  listProviders: () => ipcRenderer.invoke('providers:list'),
  saveProvider: (p) => ipcRenderer.invoke('providers:save', p),
  removeProvider: (id) => ipcRenderer.invoke('providers:remove', id),
  estimate: (r) => ipcRenderer.invoke('batch:estimate', r),
  draftBatch: (r) => ipcRenderer.invoke('batch:draft', r),
  run: (r) => ipcRenderer.invoke('batch:run', r),
  enqueue: (r) => ipcRenderer.invoke('batch:enqueue', r),
  listQueue: () => ipcRenderer.invoke('batch:queue'),
  listWebhooks: () => ipcRenderer.invoke('webhooks:list'),
  rotateWebhookToken: (id) => ipcRenderer.invoke('webhooks:rotate', id),
  listPending: () => ipcRenderer.invoke('pending:list'),
  approvePending: (id) => ipcRenderer.invoke('pending:approve', id),
  rejectPending: (id) => ipcRenderer.invoke('pending:reject', id),
  listSchedules: () => ipcRenderer.invoke('schedules:list'),
  createSchedule: (input) => ipcRenderer.invoke('schedules:create', input),
  updateSchedule: (id, update) => ipcRenderer.invoke('schedules:update', id, update),
  deleteSchedule: (id) => ipcRenderer.invoke('schedules:delete', id),
  runScheduleNow: (id) => ipcRenderer.invoke('schedules:run-now', id),
  cancelJob: (id) => ipcRenderer.invoke('batch:cancel-job', id),
  spend: () => ipcRenderer.invoke('batch:spend'),
  cancel: () => ipcRenderer.invoke('batch:cancel'),
  listHistory: () => ipcRenderer.invoke('history:list'),
  listLibrary: (q) => ipcRenderer.invoke('library:list', q),
  updateLibraryAsset: (runId, file, patch) => ipcRenderer.invoke('library:update', runId, file, patch),
  // Sharing needs the web server's public /share route: desktop files have no public URL.
  shareLibraryAsset: async () => ({ ok: false as const, error: 'Chia sẻ liên kết chỉ dùng được ở chế độ web.' }),
  openHistory: (id) => ipcRenderer.invoke('history:open', id),
  onEvent: (cb) => {
    const h = (_: unknown, e: QueueEvent) => cb(e);
    ipcRenderer.on('batch:event', h);
    return () => ipcRenderer.removeListener('batch:event', h);
  },
};
contextBridge.exposeInMainWorld('skyloom', api);
