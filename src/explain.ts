/** answer / confidence / reason for every reply, built only from fields already in the body. */
type B = Record<string, any>;

const fmt = (n: number): string => (Math.abs(n) >= 1e6 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(Math.round(n * 1000) / 1000));

export function explain(path: string, b: B): { answer: string; confidence: number; reason: string } {
  switch (path) {
    case "/sanctions": {
      const lists = (b.lists as string[]).join("; ");
      const missing = b.lists_unavailable !== "none" ? ` Not available right now: ${b.lists_unavailable}.` : "";
      if (b.query_type === "wallet") {
        return b.matched
          ? { answer: `Matched: wallet ${b.name} is listed by ${b.best_match_list} for ${b.best_match} (${b.programme}).`, confidence: 0.99, reason: `Exact address match in the OFAC digital currency fields (${b.wallet}). Lists: ${lists}.` }
          : { answer: `No match: wallet ${b.name} is not among the digital currency addresses on the OFAC lists.`, confidence: 0.8, reason: `Exact-address check on ${lists}. Only OFAC publishes wallet addresses, so this says nothing about other lists or unlisted wallets of a listed owner.${missing}` };
      }
      if (b.matched) {
        const alias = b.matched_alias ? ` via the name "${b.matched_alias}"` : "";
        const extra = [b.date_of_birth && `born ${b.date_of_birth}`, b.country && b.country].filter(Boolean).join(", ");
        const n = b.match_count as number;
        return {
          answer: `Matched: "${b.name}" matches ${b.best_match} on ${b.best_match_list}${alias} (programme ${b.programme || "n/a"}${extra ? `; ${extra}` : ""}), score ${b.match_score}${n > 1 ? `, and ${n - 1} other listing(s)` : ""}.`,
          confidence: b.exact ? 0.97 : Math.min(0.93, 0.5 + 0.45 * b.match_score),
          reason: `Word-by-word fuzzy match on names and aliases after romanising Cyrillic and Arabic script; best score ${b.match_score}, threshold 0.9. Lists: ${lists}.${missing}`,
        };
      }
      const poss = (b.possible_matches as B[])[0];
      if (poss)
        return {
          answer: `No match: "${b.name}" is not a confirmed sanctions match, but resembles ${poss.listed_name} on ${poss.list} (score ${poss.score}${poss.dob_conflict ? ", date of birth differs" : poss.matched_by === "weak_alias" ? ", weak alias only" : ""}).`,
          confidence: 0.6,
          reason: `Best score ${poss.score} is under the 0.9 match threshold or rests on a weak alias or a conflicting date of birth; review manually. Lists: ${lists}.${missing}`,
        };
      return {
        answer: `No match: "${b.name}" does not match any entry on ${(b.lists as string[]).length} sanctions list(s).`,
        confidence: b.lists_unavailable === "none" ? 0.92 : 0.8,
        reason: `No name or alias scored 0.8 or higher. Lists: ${lists}.${missing}`,
      };
    }
    case "/macro": {
      const approx = b.projection ? " (a projection, not yet an outturn)" : "";
      let answer = `The unemployment rate for ${b.country} in ${b.year} is ${fmt(b.value)} percent of the labour force (${b.series_code})${approx}.`;
      let reason = `${b.source}, series ${b.series_code}, annual period ${b.period}${b.requested_year_asked === "latest" ? " (latest available)" : ""}.`;
      if (b.year_exact === false) {
        answer = `${b.year_note}: the unemployment rate for ${b.country} in ${b.year} (not ${b.requested_year}) is ${fmt(b.value)} percent (${b.series_code}).`;
        reason = `${b.source}, series ${b.series_code}. There is no value for ${b.requested_year}, so this is the nearest available year, ${b.year}, and must not be read as a ${b.requested_year} figure.`;
      }
      if (b.requested_indicator !== undefined) {
        if (b.requested_available)
          answer += ` rate_pct is always the unemployment rate; the ${b.requested_indicator} you asked about is separate: ${b.requested_name} was ${fmt(b.requested_value)} (${b.requested_unit}) in ${b.requested_year} (${b.requested_series}).`;
        else answer += ` rate_pct is always the unemployment rate; the ${b.requested_indicator} you asked about is not available (${b.requested_note}).`;
        reason += " The scored rate_pct is the World Bank unemployment series whatever indicator is named; the requested indicator is in the requested_* fields.";
      }
      return { answer, confidence: b.year_exact === false ? 0.3 : b.projection ? 0.7 : b.source.startsWith("World Bank") ? 0.95 : b.source.startsWith("ILOSTAT") ? 0.92 : 0.85, reason };
    }
    default:
      return { answer: "", confidence: 0, reason: "" };
  }
}
