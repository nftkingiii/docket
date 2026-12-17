/** Name normalisation, transliteration and token similarity for sanctions screening. */

const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o",
  п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e",
  ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g", ў: "u", ө: "o", ү: "u", қ: "q", ғ: "gh", ҳ: "h", җ: "zh", ә: "a", ң: "ng",
};
const ARA: Record<string, string> = {
  ا: "a", أ: "a", إ: "i", آ: "a", ء: "", ؤ: "w", ئ: "y", ب: "b", ت: "t", ث: "th", ج: "j", ح: "h", خ: "kh", د: "d", ذ: "dh",
  ر: "r", ز: "z", س: "s", ش: "sh", ص: "s", ض: "d", ط: "t", ظ: "z", ع: "a", غ: "gh", ف: "f", ق: "q", ك: "k", ک: "k", ل: "l",
  م: "m", ن: "n", ه: "h", ة: "a", و: "w", ي: "y", ی: "y", ى: "a", پ: "p", چ: "ch", گ: "g", ژ: "zh", ٱ: "a",
};
const MISC: Record<string, string> = { ß: "ss", ø: "o", æ: "ae", œ: "oe", đ: "d", ð: "d", þ: "th", ł: "l", ı: "i" };

/** Dropped because they carry no identity ("Al-Assad" vs "Assad"). */
const PARTICLES = new Set(["al", "el", "bin", "ibn", "bint", "the", "of"]);
/** Legal-form words, dropped from company names when something else remains. */
const LEGAL = new Set([
  "llc", "ltd", "limited", "inc", "incorporated", "corp", "corporation", "co", "company", "sa", "ag", "gmbh", "oao", "ooo", "zao",
  "pao", "ao", "jsc", "ojsc", "pjsc", "cjsc", "plc", "bv", "nv", "srl", "spa", "fze", "fzco", "fzc", "llp", "lp", "sarl", "sas",
  "ltda", "pte", "pvt", "bhd", "sdn", "kg", "oy", "ab", "as",
]);

export function transliterate(s: string): string {
  let out = "";
  for (const ch of s.toLowerCase()) out += CYR[ch] ?? ARA[ch] ?? MISC[ch] ?? ch;
  return out;
}

/** Lower-case ASCII tokens, accents and punctuation removed, Cyrillic/Arabic romanised, particles dropped. */
export function tokenize(name: string, entity = false): string[] {
  const base = transliterate(name).normalize("NFKD").replace(/\p{M}+/gu, "");
  let toks = base.replace(/['’ʼʻʿʾ`]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const noParticles = toks.filter((t) => !PARTICLES.has(t));
  if (noParticles.length) toks = noParticles;
  const noLegal = toks.filter((t) => !LEGAL.has(t));
  if (noLegal.length && (entity || noLegal.length < toks.length)) toks = noLegal;
  return toks;
}

/** Consonant skeleton: collapses the usual transliteration variants (Qadhafi/Gaddafi, Mohammed/Muhammad). */
export function skeleton(tok: string): string {
  let t = tok
    .replace(/dh/g, "d")
    .replace(/th/g, "t")
    .replace(/ph/g, "f")
    .replace(/[ckqg]h?/g, "k")
    .replace(/w/g, "v")
    .replace(/z/g, "s")
    .replace(/x/g, "ks")
    .replace(/(.)\1+/g, "$1");
  t = t[0] + t.slice(1).replace(/[aeiouyh]/g, "");
  return t.replace(/(.)\1+/g, "$1");
}

export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (!la || !lb) return 0;
  const range = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Uint8Array(la);
  const mb = new Uint8Array(lb);
  let m = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - range);
    const hi = Math.min(lb - 1, i + range);
    for (let j = lo; j <= hi; j++) {
      if (!mb[j] && a.charCodeAt(i) === b.charCodeAt(j)) {
        ma[i] = 1;
        mb[j] = 1;
        m++;
        break;
      }
    }
  }
  if (!m) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < la; i++) {
    if (!ma[i]) continue;
    while (!mb[k]) k++;
    if (a.charCodeAt(i) !== b.charCodeAt(k)) t++;
    k++;
  }
  const jaro = (m / la + m / lb + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < la && p < lb && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

/** Similarity of two tokens, 0..1. Numbers must be equal. */
export function tokenSim(a: string, b: string): number {
  if (a === b) return 1;
  const digitsA = /\d/.test(a);
  const digitsB = /\d/.test(b);
  if (digitsA || digitsB) return 0;
  let s = jaroWinkler(a, b);
  if (a.length >= 4 && b.length >= 4 && s < 0.96) {
    // transliteration variants (Qadhafi/Gaddafi, Mohammed/Muhammad) share a consonant skeleton; the spellings must
    // still look alike (first letter excepted, as k/q/g/c swap) so unrelated words that collide are not merged
    const sa = skeleton(a);
    if ((sa.length >= 3 || (sa.length === 2 && a.length >= 6 && b.length >= 6)) && sa === skeleton(b) && Math.max(s, jaroWinkler(a.slice(1), b.slice(1))) >= 0.85) s = 0.96;
  }
  return s;
}

/** A query token counts as the same word when at least this similar. */
export const ALIGN_MIN = 0.92;

export interface NameScore {
  score: number;
  aligned: boolean;
}

/**
 * Score a query against one listed name. Every query word must find a counterpart; a name may carry extra
 * words (patronymic, second surname): 5% for one, 15% for two, more for further words, so a second surname alone is a possible match, not a match. A single word only matches a
 * single-word listing, so common names are not flagged on a partial overlap.
 */
export function scoreNames(q: string[], c: string[]): NameScore {
  const n = q.length;
  const m = c.length;
  if (!n || !m) return { score: 0, aligned: false };
  if (n === 1 && m > 1) return { score: 0, aligned: false };
  const pairs: [number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const s = tokenSim(q[i]!, c[j]!);
      if (s >= ALIGN_MIN) pairs.push([s, i, j]);
    }
  }
  pairs.sort((x, y) => y[0] - x[0]);
  const usedQ = new Set<number>();
  const usedC = new Set<number>();
  let sum = 0;
  for (const [s, i, j] of pairs) {
    if (usedQ.has(i) || usedC.has(j)) continue;
    usedQ.add(i);
    usedC.add(j);
    sum += s;
  }
  const all = usedQ.size === n;
  const mean = sum / n;
  const extra = Math.max(0, m - n);
  const factor = extra === 0 ? 1 : extra === 1 ? 0.95 : Math.max(0.5, 0.85 - 0.05 * (extra - 2));
  // a partial alignment gets a score too, so it can surface as a "closest" name, but is never a match
  const score = all ? mean * factor : (sum / Math.max(n, m)) * 0.8;
  return { score, aligned: all };
}

/** Normalised address key: EVM addresses are case-insensitive, everything else is case-sensitive. */
export const addressKey = (a: string): string => {
  const t = a.trim();
  return /^0x[0-9a-f]{40}$/i.test(t) ? t.toLowerCase() : t;
};

export function looksLikeAddress(s: string): boolean {
  const t = s.trim();
  if (/\s/.test(t)) return false;
  if (/^0x[0-9a-f]{40}$/i.test(t)) return true;
  return /^[A-Za-z0-9]{26,110}$/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t);
}
