export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ctx {
  fetch: FetchFn;
  now: () => number;
  /** timeout for small API calls */
  timeoutMs: number;
  /** timeout for whole sanctions-list downloads */
  listTimeoutMs: number;
  /** pause before the one retry of a failed list download (default 1500) */
  retryDelayMs?: number;
  /** overall deadline of one /macro request (default 12000) */
  macroDeadlineMs?: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export const UA = "docket-miner/0.1";

export async function getJson(ctx: Ctx, url: string, timeoutMs = ctx.timeoutMs): Promise<unknown> {
  const r = await ctx.fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`http_${r.status}`);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    // some upstream firewalls answer 200 with an HTML block page
    throw new Error("not_json");
  }
}

/** A list download: the Response is returned unread so callers can stream it. One retry, for a dropped connection or a 5xx. */
export async function getList(ctx: Ctx, url: string): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, ctx.retryDelayMs ?? 1500));
    try {
      const r = await ctx.fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(ctx.listTimeoutMs) });
      if (r.ok) return r;
      last = new Error(`http_${r.status}`);
      if (r.status < 500) break; // a 4xx will not change
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

export class TtlCache<V> {
  private m = new Map<string, { v: V; at: number }>();
  constructor(
    private ttlMs: number,
    private now: () => number,
    private max = 2000,
  ) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.now() - e.at >= this.ttlMs) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V): void {
    if (this.m.size >= this.max) this.m.clear();
    this.m.set(k, { v, at: this.now() });
  }
}
