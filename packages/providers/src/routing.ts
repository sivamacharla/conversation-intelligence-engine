import type { BudgetGate } from './budget';
import type { GenerateRequest, GenerateResult, LlmProvider } from './types';

/**
 * Uses a different model of the same provider for some purposes, for example a cheaper one for the
 * critic. The routes are fixed configuration: nothing here reacts to an error, a price or a limit,
 * so a refused or failed call is never sent to another model.
 */
export interface RoutedProvider extends LlmProvider {
  readonly routes: ReadonlyMap<string, LlmProvider>;
}

export function routeByPurpose(base: LlmProvider, routes: Readonly<Record<string, LlmProvider>>): RoutedProvider {
  const map = new Map(Object.entries(routes));
  for (const [purpose, p] of map) if (p.name !== base.name) throw new Error(`route ${purpose} uses provider ${p.name}, but only ${base.name} is configured`);
  return {
    name: base.name,
    model: base.model,
    routes: map,
    generate: <T>(request: GenerateRequest<T>): Promise<GenerateResult<T>> => (map.get(request.purpose) ?? base).generate(request),
  };
}

/**
 * Applies a wrapper (budget, instrumentation, retries) to each model behind a routed provider, so
 * every call is held, priced and recorded under the model that really runs it.
 */
export function mapModels(provider: LlmProvider, wrap: (p: LlmProvider) => LlmProvider): LlmProvider {
  const routes = (provider as Partial<RoutedProvider>).routes;
  return routes ? routeByPurpose(wrap(provider), Object.fromEntries([...routes].map(([k, p]) => [k, wrap(p)]))) : wrap(provider);
}

/** Every gate must agree. If one refuses, what the earlier ones held is given back. */
export function allGates(...gates: BudgetGate[]): BudgetGate {
  return {
    async hold(model, estimatedInput, maxOutput) {
      const holds: Array<Awaited<ReturnType<BudgetGate['hold']>>> = [];
      try {
        for (const g of gates) holds.push(await g.hold(model, estimatedInput, maxOutput));
      } catch (error) {
        for (const h of holds) await h.release();
        throw error;
      }
      return {
        settle: async (m, usage, failure) => {
          for (const h of holds) await h.settle(m, usage, failure);
        },
        release: async () => {
          for (const h of holds) await h.release();
        },
      };
    },
  };
}
