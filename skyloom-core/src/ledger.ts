import { BudgetExceededError } from './types.ts';
import { usd } from './types.ts';
import type { MicroUsd } from './types.ts';

/**
 * Hard spend caps from the brief (Vincent's numbers, unchanged): $10/day, $50/month.
 * Boundaries are UTC calendar days/months. The ledger is the persistent record of settled
 * spend; reservations (in-memory only) cover estimates of batches that are running or
 * about to run, so a second batch dequeuing mid-run sees the first batch's full estimate.
 * A restart loses reservations — running jobs are marked failed on recovery, and queued
 * jobs re-check at dequeue — so the ledger never over-counts after a crash.
 */
export const DAILY_CAP_MICRO: MicroUsd = usd(10);
export const MONTHLY_CAP_MICRO: MicroUsd = usd(50);

export interface SpendEntry { at: number; amount: MicroUsd; batchId?: string; label?: string }
export interface LedgerData { version: 1; entries: SpendEntry[] }
export interface LedgerStore {
  load(): Promise<LedgerData>;
  save(data: LedgerData): Promise<void>;
}
export const emptyLedgerData = (): LedgerData => ({ version: 1, entries: [] });

/** In-memory store (demo mode, tests): spend is lost on restart. */
export const memoryLedgerStore = (): LedgerStore & { data: LedgerData } => {
  let data = emptyLedgerData();
  return { get data() { return data; }, load: async () => data, save: async (d) => { data = d; } };
};

export interface SpendSummary {
  spentToday: MicroUsd;
  remainingToday: MicroUsd;
  spentMonth: MicroUsd;
  remainingMonth: MicroUsd;
  dailyCap: MicroUsd;
  monthlyCap: MicroUsd;
}

const dayKey = (at: number): string => new Date(at).toISOString().slice(0, 10);
const monthKey = (at: number): string => new Date(at).toISOString().slice(0, 7);
const startOfMonth = (now: number): number => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const fmt = (m: MicroUsd): string => `$${(m / 1_000_000).toFixed(m < 10_000 ? 4 : 2)}`;

export class SpendLedger {
  #store: LedgerStore;
  #now: () => number;
  #entries: SpendEntry[] = [];
  #reserved = new Map<string, MicroUsd>();
  #loaded = false;
  #saveRunning: Promise<void> | undefined;
  #saveScheduled = false;

  constructor(store: LedgerStore, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  /** Load settled entries. Entries older than the current UTC month can never affect either cap again, so they are dropped. */
  async load(): Promise<void> {
    const raw = await this.#store.load().catch(() => emptyLedgerData());
    const list = Array.isArray(raw.entries) ? raw.entries : [];
    const cutoff = startOfMonth(this.#now());
    this.#entries = list.filter((e): e is SpendEntry =>
      !!e && typeof e === 'object' && Number.isFinite(e.at) && Number.isFinite(e.amount) && e.amount >= 0 && e.at >= cutoff)
      .map((e) => ({ at: e.at, amount: e.amount, ...(e.batchId ? { batchId: String(e.batchId).slice(0, 100) } : {}), ...(e.label ? { label: String(e.label).slice(0, 200) } : {}) }));
    this.#loaded = true;
  }
  get loaded(): boolean { return this.#loaded; }

  #reservedTotal(): MicroUsd {
    let n = 0;
    for (const v of this.#reserved.values()) n += v;
    return n;
  }
  spentToday(now: number = this.#now()): MicroUsd {
    const k = dayKey(now);
    return this.#entries.reduce((n, e) => (dayKey(e.at) === k ? n + e.amount : n), 0);
  }
  spentThisMonth(now: number = this.#now()): MicroUsd {
    const k = monthKey(now);
    return this.#entries.reduce((n, e) => (monthKey(e.at) === k ? n + e.amount : n), 0);
  }
  remainingToday(now: number = this.#now()): MicroUsd {
    return Math.max(0, DAILY_CAP_MICRO - this.spentToday(now) - this.#reservedTotal());
  }
  remainingThisMonth(now: number = this.#now()): MicroUsd {
    return Math.max(0, MONTHLY_CAP_MICRO - this.spentThisMonth(now) - this.#reservedTotal());
  }
  summary(now: number = this.#now()): SpendSummary {
    return {
      spentToday: this.spentToday(now), remainingToday: this.remainingToday(now),
      spentMonth: this.spentThisMonth(now), remainingMonth: this.remainingThisMonth(now),
      dailyCap: DAILY_CAP_MICRO, monthlyCap: MONTHLY_CAP_MICRO,
    };
  }

  /** Throw (BudgetExceededError, naming the cap) when `amount` no longer fits. */
  check(amount: MicroUsd, now: number = this.#now()): void {
    const dayLeft = this.remainingToday(now);
    if (amount > dayLeft) {
      throw new BudgetExceededError(`Over the $10 per day cap: ${fmt(this.spentToday(now))} spent today, ${fmt(dayLeft)} left, this batch needs ${fmt(amount)}.`);
    }
    const monthLeft = this.remainingThisMonth(now);
    if (amount > monthLeft) {
      throw new BudgetExceededError(`Over the $50 per month cap: ${fmt(this.spentThisMonth(now))} spent this month, ${fmt(monthLeft)} left, this batch needs ${fmt(amount)}.`);
    }
  }

  /** Atomically (synchronous, so no second batch can slip between check and record) hold `amount` for a batch. */
  reserve(batchId: string, amount: MicroUsd, now: number = this.#now()): void {
    this.check(amount, now);
    this.#reserved.set(batchId, (this.#reserved.get(batchId) ?? 0) + amount);
  }
  /** Settle one finished item at its actual cost: the reservation shrinks, settled spend grows. */
  commit(batchId: string, actual: MicroUsd, at: number = this.#now(), label?: string): void {
    const left = Math.max(0, (this.#reserved.get(batchId) ?? 0) - actual);
    if (left > 0) this.#reserved.set(batchId, left);
    else this.#reserved.delete(batchId);
    if (actual > 0) {
      this.#entries.push({ at, amount: actual, batchId, ...(label ? { label: label.slice(0, 200) } : {}) });
      this.#scheduleSave();
    }
  }
  /** Drop whatever a batch still holds (failed, cancelled, or finished). */
  release(batchId: string): void {
    this.#reserved.delete(batchId);
  }

  #scheduleSave(): void {
    if (this.#saveRunning) { this.#saveScheduled = true; return; }
    this.#saveRunning = this.#persist().finally(() => {
      this.#saveRunning = undefined;
      if (this.#saveScheduled) { this.#saveScheduled = false; this.#scheduleSave(); }
    });
  }
  async #persist(): Promise<void> {
    await this.#store.save({ version: 1, entries: this.#entries });
  }
  /** Wait until every scheduled save has landed (call at batch end). */
  async flush(): Promise<void> {
    for (;;) {
      if (!this.#saveRunning && !this.#saveScheduled) return;
      if (!this.#saveRunning && this.#saveScheduled) this.#scheduleSave();
      await this.#saveRunning;
    }
  }
}
