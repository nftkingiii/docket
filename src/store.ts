/** In-memory sanctions store: loads every list, refreshes on a timer and on demand, screens names and wallets. */
import { type Ctx, HttpError, TtlCache } from "./core.ts";
import { ALL_SOURCES, type Entry, type EntryType, type SourceDef } from "./lists.ts";
import { addressKey, ALIGN_MIN, jaroWinkler, scoreNames, skeleton, tokenize, tokenSim } from "./names.ts";

export const REFRESH_MS = Number(process.env.DOCKET_REFRESH_HOURS ?? 6) * 3_600_000; // well inside the 12 h ceiling
/** A list older than this is not screened against; a critical one makes the whole answer a refusal. */
export const MAX_AGE_MS = 24 * 3_600_000;
/** A list that failed to load is retried after this long, not on every request. */
export const RETRY_MS = 5 * 60_000;
/** A list that has never loaded is retried much sooner: until it is in there is nothing to answer from. */
export const FIRST_RETRY_MS = 20_000;
/** How long a request right after start waits for the lists that are still loading. */
export const INITIAL_WAIT_MS = 15_000;

export const MATCH_MIN = 0.9;
export const POSSIBLE_MIN = 0.8;

interface NameRec {
  entry: Entry;
  name: string;
  weak: boolean;
  toks: string[];
}

interface SourceState {
  def: SourceDef;
  entries: Entry[];
  loadedAt?: number;
  published?: string;
  lastError?: string;
  lastAttempt?: number;
}

export interface Match {
  list: string;
  id: string;
  listed_name: string;
  matched_name: string;
  type: EntryType;
  programs: string[];
  score: number;
  matched_by: "name" | "alias" | "weak_alias" | "wallet";
  dob: string;
  country: string;
  dob_match?: boolean;
  dob_conflict?: boolean;
  country_match?: boolean;
  wallet?: string;
}

export interface ListStatus {
  list: string;
  published: string;
  loaded_at: string;
  entries: number;
}

export interface ScreenInput {
  name: string;
  dob?: string;
  country?: string;
}

export interface ScreenResult {
  kind: "name" | "wallet";
  matched: boolean;
  score: number;
  matches: Match[];
  possible: Match[];
  closest: Match[];
  lists: ListStatus[];
  unavailable: { list: string; reason: string }[];
  exact: boolean;
}

const yearsOf = (s: string): number[] => [...s.matchAll(/\b(1[89]\d\d|20\d\d)\b/g)].map((m) => Number(m[1]));
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export class SanctionsStore {
  readonly sources: SourceState[];
  private recs: NameRec[] = [];
  private tokenIndex = new Map<string, number[]>();
  private skelIndex = new Map<string, string[]>();
  private vocab: string[] = [];
  private wallets = new Map<string, { entry: Entry; ccy: string; addr: string }[]>();
  private refreshing: Promise<void> | null = null;
  private waiters: (() => void)[] = [];
  private firstStart?: number; // wall-clock start of the first load, for the shared start-up wait
  private vocabCache: TtlCache<Map<string, number>>;

  constructor(
    private ctx: Ctx,
    defs: SourceDef[] = ALL_SOURCES,
    private initialWaitMs = INITIAL_WAIT_MS,
  ) {
    this.sources = defs.map((def) => ({ def, entries: [] }));
    this.vocabCache = new TtlCache(REFRESH_MS, ctx.now, 4000);
  }

  // ------------------------------------------------------------ loading

  private isDue(s: SourceState): boolean {
    const wait = s.loadedAt !== undefined && s.lastError === undefined ? REFRESH_MS : s.loadedAt === undefined ? FIRST_RETRY_MS : RETRY_MS;
    return s.lastAttempt === undefined || this.ctx.now() - s.lastAttempt >= wait;
  }

  /** Reload the lists now (all of them, or only those due). A list that fails keeps its previous data; nothing is thrown. */
  refresh(onlyDue = false): Promise<void> {
    if (!this.refreshing) {
      this.firstStart ??= Date.now();
      this.refreshing = (async () => {
        for (const s of this.sources) {
          if (onlyDue && !this.isDue(s)) continue;
          s.lastAttempt = this.ctx.now();
          try {
            const got = await s.def.load(this.ctx);
            if (!got.entries.length) throw new Error("empty_list");
            s.entries = got.entries;
            s.loadedAt = this.ctx.now();
            s.published = got.published;
            s.lastError = undefined;
            this.reindex(); // each list is usable as soon as it is in, not when the slowest one is
          } catch (e) {
            s.lastError = e instanceof Error ? e.message : String(e);
          }
          this.wake();
        }
      })().finally(() => {
        this.refreshing = null;
        this.wake();
      });
    }
    return this.refreshing;
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Wait until `cond` holds, re-checking after every list that finishes loading, or until the refresh ends. */
  private async until(cond: () => boolean, p: Promise<void>): Promise<void> {
    let over = false;
    void p.then(() => (over = true));
    while (!cond() && !over) await Promise.race([new Promise<void>((r) => this.waiters.push(r)), p]);
  }

  /** Resolves when no refresh is running (for tests and shutdown). */
  settled(): Promise<void> {
    return this.refreshing ?? Promise.resolve();
  }

  private age(s: SourceState): number {
    return s.loadedAt === undefined ? Infinity : this.ctx.now() - s.loadedAt;
  }

  private usable(): SourceState[] {
    return this.sources.filter((s) => this.age(s) < MAX_AGE_MS);
  }

  /** Called per request: kicks a refresh when due, waits for it only when there is nothing fresh enough to serve. */
  async ensure(): Promise<void> {
    const due = this.sources.some((s) => this.isDue(s));
    const critical = this.sources.filter((s) => s.def.critical);
    if (due) void this.refresh(true);
    const p = this.refreshing;
    if (p) {
      // Right after start the slow lists are still downloading. Give them a bounded wait so early answers are not
      // missing lists, but never make a caller wait out the 50 MB UK file: answer from what is loaded and say so.
      if (this.sources.some((s) => s.loadedAt === undefined && s.lastError === undefined)) await Promise.race([p, new Promise((r) => setTimeout(r, Math.max(0, this.initialWaitMs - (Date.now() - (this.firstStart ?? Date.now())))).unref())]);
      // no OFAC SDN yet: nothing to answer from, so wait for that one list (not for the slow ones after it)
      await this.until(() => !critical.some((s) => this.age(s) >= MAX_AGE_MS), p);
    }
    const stale = critical.filter((s) => this.age(s) >= MAX_AGE_MS);
    if (stale.length) {
      const never = stale.every((s) => s.loadedAt === undefined);
      throw new HttpError(503, never ? "lists_loading" : "lists_stale", {
        message: never
          ? `${stale.map((s) => s.def.label).join(", ")} has not loaded yet; retry shortly`
          : `${stale.map((s) => s.def.label).join(", ")} could not be refreshed and is older than ${MAX_AGE_MS / 3_600_000} hours; refusing to screen against stale data`,
        lists: stale.map((s) => ({ list: s.def.label, loaded_at: s.loadedAt === undefined ? "never" : new Date(s.loadedAt).toISOString(), last_error: s.lastError ?? "" })),
      });
    }
  }

  private reindex(): void {
    this.recs = [];
    this.tokenIndex = new Map();
    this.skelIndex = new Map();
    this.wallets = new Map();
    this.vocabCache = new TtlCache(REFRESH_MS, this.ctx.now, 4000);
    for (const s of this.sources) {
      for (const e of s.entries) {
        const entity = e.type !== "individual";
        for (const n of e.names) {
          const toks = tokenize(n.name, entity);
          if (!toks.length) continue;
          const id = this.recs.length;
          this.recs.push({ entry: e, name: n.name, weak: n.weak, toks });
          for (const t of new Set(toks)) {
            const a = this.tokenIndex.get(t);
            if (a) a.push(id);
            else this.tokenIndex.set(t, [id]);
          }
        }
        for (const w of e.wallets) {
          const k = addressKey(w.addr);
          const a = this.wallets.get(k);
          const row = { entry: e, ccy: w.ccy, addr: w.addr };
          if (a) a.push(row);
          else this.wallets.set(k, [row]);
        }
      }
    }
    this.vocab = [...this.tokenIndex.keys()];
    for (const t of this.vocab) {
      if (t.length < 4) continue;
      const k = skeleton(t);
      const a = this.skelIndex.get(k);
      if (a) a.push(t);
      else this.skelIndex.set(k, [t]);
    }
  }

  // ------------------------------------------------------------ screening

  status(): { lists: ListStatus[]; unavailable: { list: string; reason: string }[] } {
    const lists: ListStatus[] = [];
    const unavailable: { list: string; reason: string }[] = [];
    for (const s of this.sources) {
      if (this.age(s) < MAX_AGE_MS) lists.push({ list: s.def.label, published: s.published ?? "", loaded_at: new Date(s.loadedAt!).toISOString(), entries: s.entries.length });
      else unavailable.push({ list: s.def.label, reason: s.lastError ?? "not loaded" });
    }
    return { lists, unavailable };
  }

  /** Vocabulary tokens similar to `t` (token -> similarity). */
  private similarTokens(t: string): Map<string, number> {
    const hit = this.vocabCache.get(t);
    if (hit) return hit;
    const out = new Map<string, number>();
    if (this.tokenIndex.has(t)) out.set(t, 1);
    if (!/\d/.test(t)) {
      for (const v of this.vocab) {
        if (v === t || Math.abs(v.length - t.length) > 3) continue;
        if (jaroWinkler(t, v) >= ALIGN_MIN - 0.02) out.set(v, tokenSim(t, v));
      }
      if (t.length >= 4) for (const v of this.skelIndex.get(skeleton(t)) ?? []) if (!out.has(v)) out.set(v, tokenSim(t, v));
    }
    for (const [v, s] of out) if (s < ALIGN_MIN) out.delete(v);
    this.vocabCache.set(t, out);
    return out;
  }

  screenWallet(address: string): ScreenResult {
    const key = addressKey(address);
    const hits = this.wallets.get(key) ?? [];
    const matches = hits.map(({ entry, ccy, addr }) => this.toMatch(entry, entry.name, 1, "wallet", { wallet: `${ccy} ${addr}` }));
    const st = this.status();
    return { kind: "wallet", matched: matches.length > 0, score: matches.length ? 1 : 0, matches, possible: [], closest: [], exact: true, ...st };
  }

  screenName(input: ScreenInput): ScreenResult {
    const qTokens = tokenize(input.name, true);
    const st = this.status();
    if (!qTokens.length) throw new HttpError(400, "name_has_no_letters", { name: input.name });
    const qPerson = tokenize(input.name, false);
    const cand = new Set<number>();
    for (const toks of [qTokens, qPerson]) {
      for (const qt of toks) {
        for (const v of this.similarTokens(qt).keys()) for (const id of this.tokenIndex.get(v) ?? []) cand.add(id);
      }
    }
    const best = new Map<Entry, { rec: NameRec; score: number }>();
    for (const id of cand) {
      const rec = this.recs[id]!;
      const q = rec.entry.type === "individual" ? qPerson : qTokens;
      const r = scoreNames(q, rec.toks);
      if (!r.aligned && r.score < POSSIBLE_MIN - 0.2) continue;
      const score = r.aligned ? r.score : Math.min(r.score, POSSIBLE_MIN - 0.01);
      const cur = best.get(rec.entry);
      if (!cur || score > cur.score || (score === cur.score && cur.rec.weak && !rec.weak)) best.set(rec.entry, { rec, score });
    }
    const wantYears = input.dob ? yearsOf(input.dob) : [];
    const wantCountry = (input.country ?? "").trim().toLowerCase();
    const matches: Match[] = [];
    const possible: Match[] = [];
    const closest: Match[] = [];
    for (const { rec, score } of best.values()) {
      const e = rec.entry;
      const by = rec.name === e.name ? "name" : rec.weak ? "weak_alias" : "alias";
      const extra: Partial<Match> = {};
      let demote = false;
      if (wantYears.length) {
        const have = e.dobs.flatMap(yearsOf);
        if (have.length) {
          const ok = have.some((y) => wantYears.some((w) => Math.abs(y - w) <= 1));
          extra.dob_match = ok;
          if (!ok) {
            extra.dob_conflict = true;
            demote = true;
          }
        }
      }
      if (wantCountry) extra.country_match = e.countries.some((c) => c.toLowerCase().includes(wantCountry) || wantCountry.includes(c.toLowerCase()));
      const m = this.toMatch(e, rec.name, score, by, extra);
      if (score >= MATCH_MIN && !rec.weak && !demote) matches.push(m);
      else if (score >= POSSIBLE_MIN) possible.push(m);
      else closest.push(m);
    }
    const byScore = (a: Match, b: Match) => b.score - a.score || a.list.localeCompare(b.list);
    matches.sort(byScore);
    possible.sort(byScore);
    closest.sort(byScore);
    const top = matches[0] ?? possible[0] ?? closest[0];
    return {
      kind: "name",
      matched: matches.length > 0,
      score: top ? top.score : 0,
      matches: matches.slice(0, 10),
      possible: possible.slice(0, 5),
      closest: closest.slice(0, 3),
      exact: matches.some((m) => m.score >= 0.999),
      ...st,
    };
  }

  private toMatch(e: Entry, matchedName: string, score: number, by: Match["matched_by"], extra: Partial<Match>): Match {
    return {
      list: e.list,
      id: e.id,
      listed_name: e.name,
      matched_name: matchedName,
      type: e.type,
      programs: e.programs,
      score: round6(score),
      matched_by: by,
      dob: [...new Set(e.dobs)].slice(0, 3).join("; "),
      country: [...new Set(e.countries)].slice(0, 3).join("; "),
      ...extra,
    };
  }
}
