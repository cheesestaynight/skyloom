import { NoProviderError } from './types.ts';
import type { Call, Kind, MicroUsd, Provider } from './types.ts';

export type Strategy = 'priority' | 'cheapest';

/**
 * Providers the user has configured (each with their own key). Routing never invents a provider:
 * only registered ones are candidates, in the order the user listed them or by estimated cost.
 */
export class Registry {
  #providers: Provider[] = [];
  register(p: Provider): this {
    if (this.#providers.some((x) => x.id === p.id)) throw new Error(`Provider already registered: ${p.id}`);
    this.#providers.push(p);
    return this;
  }
  get(id: string): Provider | undefined {
    return this.#providers.find((p) => p.id === id);
  }
  list(): readonly Provider[] {
    return this.#providers;
  }
  /** Candidates able to serve `call`, best first. Stable: ties keep registration order. */
  route(call: Call, strategy: Strategy = 'priority'): Provider[] {
    const ok = this.#providers.filter((p) => p.kinds.includes(call.kind));
    if (strategy === 'priority') return ok;
    // 'cheapest' only considers providers that can price this exact call: a provider whose estimate()
    // throws (a duration, aspect or resolution its model cannot do) cannot serve it, so it is skipped
    // rather than quoted and failed at run time. 'priority' routing is unchanged.
    return ok
      .map((p, i) => {
        try { return { p, i, c: p.estimate(call) }; } catch { return undefined; }
      })
      .filter((x): x is { p: Provider; i: number; c: MicroUsd } => x !== undefined)
      .sort((a, b) => a.c - b.c || a.i - b.i)
      .map((x) => x.p);
  }
  /** First provider for `call` under `strategy`, priced: the first registered provider that can serve it ('priority'), or the cheapest one that can ('cheapest'). Throws when none can serve it. The run routes with the same strategy, so quoting through here is what makes the quote name the provider the run will actually use first. */
  pick(call: Call, strategy: Strategy = 'priority'): { provider: Provider; cost: MicroUsd } {
    // Skip providers that cannot serve this exact call (their estimate throws: wrong duration,
    // no end-frame support, no reference images) instead of quoting one that would drop part
    // of the request or fail at run time. The run's queue falls back the same way.
    for (const provider of this.route(call, strategy)) {
      try { return { provider, cost: provider.estimate(call) }; } catch { /* cannot serve this call */ }
    }
    throw new NoProviderError(`No provider registered for ${call.kind}.`);
  }
  /** Cheapest estimate across providers, used to price a batch before running it. */
  cheapest(call: Call): { provider: Provider; cost: MicroUsd } {
    return this.pick(call, 'cheapest');
  }
  kindsCovered(): Kind[] {
    return [...new Set(this.#providers.flatMap((p) => [...p.kinds]))];
  }
}
