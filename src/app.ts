import { type Ctx, HttpError, type Reply } from "./core.ts";
import { explain } from "./explain.ts";
import { createMacro } from "./macro.ts";
import { createSanctions } from "./sanctions.ts";
import { SanctionsStore } from "./store.ts";

export const defaultCtx = (): Ctx => ({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  timeoutMs: 20_000,
  listTimeoutMs: 120_000,
});

export function createApp(ctx: Ctx = defaultCtx(), store = new SanctionsStore(ctx)) {
  const sanctions = createSanctions(store);
  const macro = createMacro(ctx);

  const routes: Record<string, (q: URLSearchParams) => Promise<Record<string, unknown>>> = {
    "/sanctions": sanctions,
    "/macro": macro,
  };

  async function handle(path: string, query: URLSearchParams): Promise<Reply> {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    for (const v of query.values()) {
      if (v.length > 512) return { status: 400, body: { error: "param_too_long", max: 512 } };
    }
    try {
      const body = await route(query);
      const e = explain(path, body);
      return { status: 200, body: { ...body, ...e, confidence: Math.round(e.confidence * 100) / 100 } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      return { status: 502, body: { error: "upstream_failure" } };
    }
  }
  return Object.assign(handle, { store });
}
