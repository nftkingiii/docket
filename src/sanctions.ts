import { HttpError } from "./core.ts";
import { looksLikeAddress } from "./names.ts";
import type { Match, ScreenResult, SanctionsStore } from "./store.ts";

export function createSanctions(store: SanctionsStore) {
  return async function screen(q: URLSearchParams): Promise<Record<string, unknown>> {
    const get = (...ks: string[]): string => ks.map((k) => q.get(k)?.trim()).find((v) => v) ?? "";
    const wallet = get("address", "wallet");
    const name = get("name", "query", "entity", "subject");
    const subject = wallet || name;
    if (!subject) throw new HttpError(400, "missing_name", { message: "give name=<person, company or wallet address>" });
    await store.ensure();

    const isWallet = Boolean(wallet) || looksLikeAddress(name);
    const r: ScreenResult = isWallet ? store.screenWallet(subject) : store.screenName({ name: subject, dob: get("dob", "date_of_birth", "birth_date"), country: get("country", "nationality") });
    const checked = isWallet ? r.lists.filter((l) => l.list.startsWith("OFAC")) : r.lists;
    if (!checked.length) throw new HttpError(503, "lists_unavailable", { message: "no list that can answer this query is loaded" });

    const top: Match | undefined = r.matches[0] ?? r.possible[0];
    return {
      name: subject,
      query_type: r.kind,
      matched: r.matched,
      match_score: r.score,
      match_count: r.matches.length,
      matches: r.matches,
      possible_matches: r.possible,
      closest_names: r.closest,
      lists: checked.map((l) => `${l.list} (${l.published})`),
      lists_unavailable: r.unavailable.map((u) => u.list).join("; ") || "none",
      best_match: top ? top.listed_name : "",
      best_match_list: top ? top.list : "",
      best_match_id: top ? top.id : "",
      best_match_type: top ? top.type : "",
      matched_alias: top && top.matched_name !== top.listed_name ? top.matched_name : "",
      programme: top ? top.programs.join("; ") : "",
      date_of_birth: top ? top.dob : "",
      country: top ? top.country : "",
      wallet: top?.wallet ?? "",
      exact: r.exact,
      checked_at: new Date().toISOString(),
    };
  };
}
