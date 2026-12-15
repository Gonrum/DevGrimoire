import { Injectable } from '@nestjs/common';
import { LlmEndpointsService } from './llm-endpoints.service';
import { LlmHealthService } from './llm-health.service';
import { LlmPurpose, Slot } from './balancer.types';

@Injectable()
export class EndpointAllocator {
  private readonly inUse = new Map<string, number>();

  constructor(
    private readonly endpoints: LlmEndpointsService,
    private readonly health: LlmHealthService,
  ) {}

  async acquire(purpose: LlmPurpose, filter?: { requireVision?: boolean; exclude?: Set<string>; prefer?: string }): Promise<Slot | null> {
    const pool = await this.endpoints.listForPool(purpose, filter); // priority asc
    // Wunsch-Endpunkt zuerst (Lane-Bindung der Recherche), sonst Priorität.
    const prefer = filter?.prefer;
    const ordered = prefer
      ? [...pool.filter((e) => e.id === prefer), ...pool.filter((e) => e.id !== prefer)]
      : pool;
    for (const e of ordered) {
      if (filter?.exclude?.has(e.id)) continue;
      if (!this.health.isHealthy(e.id)) continue;
      const used = this.inUse.get(e.id) ?? 0;
      if (used < e.concurrency) {
        this.inUse.set(e.id, used + 1);
        return { id: e.id, provider: e.provider, baseUrl: e.baseUrl, model: e.model, timeoutMs: e.timeoutMs };
      }
    }
    return null;
  }

  /**
   * Lease a slot on ONE given endpoint for a retry of the same job (T-559).
   *
   * Skips the health check on purpose: the job's own earlier attempts (or
   * other jobs) may have opened the circuit, but this job is already bound to
   * the endpoint until its attempts are used up. Concurrency still applies:
   * `busy` means wait and ask again, `gone` means the endpoint left the pool
   * (disabled, deleted, no longer vision-capable) and the job moves on.
   */
  async acquireEndpoint(
    purpose: LlmPurpose,
    id: string,
    filter?: { requireVision?: boolean },
  ): Promise<Slot | 'busy' | 'gone'> {
    const pool = await this.endpoints.listForPool(purpose, filter);
    const e = pool.find((candidate) => candidate.id === id);
    if (!e) return 'gone';
    const used = this.inUse.get(e.id) ?? 0;
    if (used >= e.concurrency) return 'busy';
    this.inUse.set(e.id, used + 1);
    return { id: e.id, provider: e.provider, baseUrl: e.baseUrl, model: e.model, timeoutMs: e.timeoutMs };
  }

  /**
   * Gibt es überhaupt einen Kandidaten (aktiviert, gesund, nicht ausgeschlossen),
   * auch wenn er gerade ausgelastet ist? Unterscheidet „alles belegt" (warten)
   * von „kein Ersatz vorhanden" (sofort scheitern).
   */
  async hasCandidate(purpose: LlmPurpose, exclude?: Set<string>): Promise<boolean> {
    const pool = await this.endpoints.listForPool(purpose);
    return pool.some((e) => !exclude?.has(e.id) && this.health.isHealthy(e.id));
  }

  release(id: string): void {
    const used = this.inUse.get(id) ?? 0;
    if (used > 0) this.inUse.set(id, used - 1);
  }

  inFlight(id: string): number { return this.inUse.get(id) ?? 0; }

  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, n] of this.inUse) if (n > 0) out[id] = n;
    return out;
  }

  async poolCapacity(purpose: LlmPurpose, filter?: { requireVision?: boolean }): Promise<number> {
    const pool = await this.endpoints.listForPool(purpose, filter);
    return pool.filter((e) => this.health.isHealthy(e.id)).reduce((sum, e) => sum + e.concurrency, 0);
  }

  async totalCapacity(): Promise<number> {
    const purposes: LlmPurpose[] = ['chat', 'embedding', 'workflow'];
    let total = 0;
    for (const p of purposes) total += await this.poolCapacity(p);
    // Endpoints serving multiple purposes are double-counted here; that only
    // inflates the worker pool size, which is a safe upper bound.
    return Math.max(1, total);
  }
}
