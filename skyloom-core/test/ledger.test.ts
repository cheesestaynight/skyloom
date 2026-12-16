import { describe, expect, it } from 'vitest';
import { BudgetExceededError } from '../src/types.ts';
import { usd } from '../src/types.ts';
import { DAILY_CAP_MICRO, MONTHLY_CAP_MICRO, SpendLedger, emptyLedgerData } from '../src/ledger.ts';
import type { LedgerData, LedgerStore } from '../src/ledger.ts';

const memory = (seed: LedgerData = emptyLedgerData()) => {
  let data = seed;
  let saves = 0;
  const store: LedgerStore = {
    load: async () => data,
    save: async (d) => { data = d; saves++; },
  };
  return { store, get data() { return data; }, get saves() { return saves; } };
};
/** 2026-12-04 10:00 UTC. */
const T0 = Date.UTC(2026, 11, 4, 10, 0, 0);

describe('caps', () => {
  it('caps are $10/day and $50/month', () => {
    expect(DAILY_CAP_MICRO).toBe(usd(10));
    expect(MONTHLY_CAP_MICRO).toBe(usd(50));
  });

  it('a batch that fits passes; one that breaks the day cap names the day cap', async () => {
    const m = memory();
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    expect(() => l.check(usd(10), T0)).not.toThrow();
    expect(() => l.check(usd(10.01), T0)).toThrow(BudgetExceededError);
    expect(() => l.check(usd(10.01), T0)).toThrow(/per day/);
  });

  it('the month cap binds when the day still fits', async () => {
    // $9 spent on each of 5 earlier days this month: today is empty, the month is at $45.
    const entries = [1, 2, 3].map((d) => ({ at: Date.UTC(2026, 11, d, 10), amount: usd(9) }));
    entries.push({ at: Date.UTC(2026, 11, 1, 12), amount: usd(9) }, { at: Date.UTC(2026, 11, 2, 12), amount: usd(9) });
    const m = memory({ version: 1, entries });
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    expect(l.spentThisMonth(T0)).toBe(usd(45));
    expect(l.spentToday(T0)).toBe(0);
    expect(() => l.check(usd(6), T0)).toThrow(/per month/);
    expect(() => l.check(usd(5), T0)).not.toThrow();
  });

  it('UTC day boundary: late-night spend does not count the next day', async () => {
    const m = memory({ version: 1, entries: [{ at: Date.UTC(2026, 11, 3, 23, 59), amount: usd(9) }] });
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    expect(l.spentToday(T0)).toBe(0);
    expect(l.spentToday(Date.UTC(2026, 11, 3, 23, 59))).toBe(usd(9));
    expect(l.spentThisMonth(T0)).toBe(usd(9));
  });

  it('entries from last month are pruned on load', async () => {
    const m = memory({ version: 1, entries: [
      { at: Date.UTC(2026, 10, 30, 10), amount: usd(9) },
      { at: Date.UTC(2026, 11, 1, 10), amount: usd(1) },
    ] });
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    expect(l.spentThisMonth(T0)).toBe(usd(1));
  });
});

describe('reserve / commit / release', () => {
  it('a reservation blocks the same amount for the next batch, then settles per item', async () => {
    const m = memory();
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    l.reserve('a', usd(9), T0);
    expect(l.remainingToday(T0)).toBe(usd(1));
    expect(() => l.reserve('b', usd(1.01), T0)).toThrow(/per day/);
    expect(() => l.reserve('b', usd(1), T0)).not.toThrow();
    l.commit('a', usd(4), T0);
    expect(l.spentToday(T0)).toBe(usd(4));
    expect(l.remainingToday(T0)).toBe(usd(0)); // $4 spent + $5 reserved (a) + $1 reserved (b)
    l.release('a');
    l.release('b');
    expect(l.remainingToday(T0)).toBe(usd(6));
    await l.flush();
    expect(m.data.entries).toHaveLength(1);
    expect(m.data.entries[0]).toMatchObject({ amount: usd(4), batchId: 'a' });
  });

  it('committing more than reserved never drives the reservation negative', async () => {
    const m = memory();
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    l.reserve('a', usd(1), T0);
    l.commit('a', usd(2), T0);
    expect(l.spentToday(T0)).toBe(usd(2));
    expect(l.remainingToday(T0)).toBe(usd(8));
  });

  it('commits persist (coalesced) and flush waits for the write', async () => {
    const m = memory();
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    l.commit('a', usd(0.05), T0);
    l.commit('a', usd(0.05), T0 + 1000);
    l.commit('b', usd(0.05), T0 + 2000);
    await l.flush();
    expect(m.data.entries).toHaveLength(3);
    expect(m.saves).toBeGreaterThanOrEqual(1);
    expect(l.spentToday(T0)).toBe(usd(0.15));
  });

  it('summary reports spent and remaining for both caps', async () => {
    const m = memory({ version: 1, entries: [{ at: T0, amount: usd(2) }, { at: Date.UTC(2026, 11, 1, 10), amount: usd(3) }] });
    const l = new SpendLedger(m.store, () => T0);
    await l.load();
    expect(l.summary(T0)).toEqual({ spentToday: usd(2), remainingToday: usd(8), spentMonth: usd(5), remainingMonth: usd(45), dailyCap: usd(10), monthlyCap: usd(50) });
  });
});
