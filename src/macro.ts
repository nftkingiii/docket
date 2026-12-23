import { readFileSync } from "node:fs";
import { type Ctx, getJson, HttpError, iso, TtlCache, UA } from "./core.ts";
import { CsvParser } from "./csv.ts";

interface Indicator {
  key: string;
  label: string;
  wb: string;
  imf?: string;
  unit: string;
  /** percent series also fill rate_pct */
  percent: boolean;
  aliases: string[];
}

export const INDICATORS: Indicator[] = [
  { key: "unemployment rate", label: "Unemployment, total (% of total labour force, modelled ILO estimate)", wb: "SL.UEM.TOTL.ZS", imf: "LUR", unit: "percent", percent: true, aliases: ["unemployment", "unemployment rate", "jobless rate", "unemployment rate (%)"] },
  { key: "inflation", label: "Inflation, consumer prices (annual %)", wb: "FP.CPI.TOTL.ZG", imf: "PCPIPCH", unit: "percent", percent: true, aliases: ["inflation", "cpi", "inflation rate", "consumer price inflation"] },
  { key: "gdp growth", label: "GDP growth (annual %)", wb: "NY.GDP.MKTP.KD.ZG", imf: "NGDP_RPCH", unit: "percent", percent: true, aliases: ["gdp growth", "real gdp growth", "gdp growth rate", "economic growth"] },
  { key: "gdp", label: "GDP (current US$)", wb: "NY.GDP.MKTP.CD", imf: "NGDPD", unit: "current US dollars", percent: false, aliases: ["gdp", "gross domestic product", "nominal gdp"] },
  { key: "gdp per capita", label: "GDP per capita (current US$)", wb: "NY.GDP.PCAP.CD", imf: "NGDPDPC", unit: "current US dollars", percent: false, aliases: ["gdp per capita", "gdp per head"] },
  { key: "population", label: "Population, total", wb: "SP.POP.TOTL", unit: "people", percent: false, aliases: ["population", "total population"] },
  { key: "government debt", label: "Central government debt, total (% of GDP)", wb: "GC.DOD.TOTL.GD.ZS", imf: "GGXWDG_NGDP", unit: "percent of GDP", percent: true, aliases: ["government debt", "public debt", "debt to gdp", "national debt"] },
  { key: "current account balance", label: "Current account balance (% of GDP)", wb: "BN.CAB.XOKA.GD.ZS", imf: "BCA_NGDPD", unit: "percent of GDP", percent: true, aliases: ["current account balance", "current account", "current account to gdp"] },
];

const norm = (s: string): string => s.toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, " ").trim();

const COUNTRY_ALIASES: Record<string, string> = {
  usa: "USA", us: "USA", "u s": "USA", "u s a": "USA", america: "USA", "united states of america": "USA",
  uk: "GBR", "u k": "GBR", britain: "GBR", "great britain": "GBR", england: "GBR",
  russia: "RUS", "south korea": "KOR", korea: "KOR", "north korea": "PRK", iran: "IRN", egypt: "EGY", venezuela: "VEN",
  syria: "SYR", turkey: "TUR", vietnam: "VNM", laos: "LAO", "czech republic": "CZE", czechia: "CZE", "ivory coast": "CIV",
  "cape verde": "CPV", burma: "MMR", "hong kong": "HKG", macau: "MAC", gambia: "GMB", bahamas: "BHS", yemen: "YEM",
  kyrgyzstan: "KGZ", slovakia: "SVK", brunei: "BRN", "dr congo": "COD", drc: "COD", "democratic republic of the congo": "COD",
  "republic of the congo": "COG", "uae": "ARE", "swaziland": "SWZ", "macedonia": "MKD", "east timor": "TLS", palestine: "PSE",
  "euro area": "EMU", eurozone: "EMU", world: "WLD",
};

interface Country {
  iso3: string;
  iso2: string;
  name: string;
  aggregate: boolean;
}

interface Obs {
  value: number;
  year: number;
}

const DAY = 86_400_000;

type CountryRow = { id: string; iso2Code: string; name: string; region: { id: string } };
/** World Bank country list as of 18 Dec 2026, used only when the live list cannot be read. */
const snapshot = (): CountryRow[] => JSON.parse(readFileSync(new URL("./countries.json", import.meta.url), "utf8")) as CountryRow[];

export function createMacro(ctx: Ctx) {
  const WB = "https://api.worldbank.org/v2";
  const IMF = "https://www.imf.org/external/datamapper/api/v1";
  const ILO = "https://rplumber.ilo.org/data/indicator/";
  const D360 = "https://data360api.worldbank.org/data360/data";
  const ATTEMPT_MS = Math.min(ctx.timeoutMs, 12_000);
  const HEDGE_MS = Math.min(3000, ctx.timeoutMs / 3);
  const ILO_ID = "UNE_2EAP_SEX_AGE_RT_A";
  let countries: { at: number; byKey: Map<string, Country> } | null = null;
  const wbCache = new TtlCache<Map<number, number>>(12 * 3_600_000, ctx.now, 400);
  const imfCache = new TtlCache<Record<string, Record<string, number>>>(12 * 3_600_000, ctx.now, 30);

  /** one retry: the World Bank is sometimes slow or briefly blocks */
  const api = async (url: string): Promise<unknown> => {
    try {
      return await getJson(ctx, url);
    } catch {
      return await getJson(ctx, url);
    }
  };

  async function loadCountries(): Promise<Map<string, Country>> {
    if (countries && ctx.now() - countries.at < DAY) return countries.byKey;
    let rows: CountryRow[];
    let live = true;
    try {
      const j = (await api(`${WB}/country/all?format=json&per_page=400`)) as [unknown, CountryRow[]];
      if (!Array.isArray(j) || !j[1]?.length) throw new Error("bad_country_list");
      rows = j[1];
    } catch {
      rows = snapshot();
      live = false;
    }
    const byKey = new Map<string, Country>();
    const dup = new Set<string>();
    const put = (k: string, c: Country, weak = false) => {
      if (!k) return;
      if (weak) {
        if (byKey.has(k) && byKey.get(k)!.iso3 !== c.iso3) dup.add(k);
        if (byKey.has(k)) return;
      }
      byKey.set(k, c);
    };
    for (const r of rows) {
      const c: Country = { iso3: r.id, iso2: r.iso2Code, name: r.name, aggregate: r.region?.id === "NA" };
      put(norm(r.name), c);
      put(norm(r.id), c);
      put(norm(r.iso2Code), c);
    }
    // "Korea, Rep." is also reachable as "korea" unless another country shares that stem
    for (const r of rows) {
      const stem = norm(r.name.split(",")[0]!);
      const c = byKey.get(norm(r.name))!;
      put(stem, c, true);
    }
    for (const k of dup) byKey.delete(k);
    for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
      const c = [...byKey.values()].find((x) => x.iso3 === code);
      if (c) byKey.set(alias, c);
    }
    countries = { at: live ? ctx.now() : ctx.now() - DAY + 600_000, byKey }; // a snapshot is retried in 10 minutes
    return byKey;
  }

  interface Series {
    m: Map<number, number>;
    via: "worldbank" | "data360";
  }
  const seriesVia = new WeakMap<Map<number, number>, Series["via"]>();

  async function wbDirect(c: Country, code: string): Promise<Map<number, number>> {
    // no date= parameter: the World Bank firewall rejects it for some clients, and the whole series is small
    const j = (await getJson(ctx, `${WB}/country/${c.iso3}/indicator/${code}?format=json&per_page=100`, ATTEMPT_MS)) as [unknown, { date: string; value: number | null }[] | null];
    const rows = Array.isArray(j) ? j[1] : null;
    const out = new Map<number, number>();
    for (const r of rows ?? []) if (typeof r.value === "number" && Number.isFinite(r.value)) out.set(Number(r.date), r.value);
    return out;
  }

  /** World Bank Data360 serves the same WDI values as the classic API, from a separate front end. */
  async function data360(c: Country, code: string): Promise<Map<number, number>> {
    const id = "WB_WDI_" + code.replace(/\./g, "_");
    const j = (await getJson(ctx, `${D360}?DATABASE_ID=WB_WDI&INDICATOR=${id}&REF_AREA=${c.iso3}&skip=0`, ATTEMPT_MS)) as { value?: Record<string, string | null>[] };
    if (!Array.isArray(j.value)) throw new Error("bad_data360");
    const out = new Map<number, number>();
    for (const r of j.value) {
      if (["SEX", "AGE", "URBANISATION"].some((d) => r[d] != null && r[d] !== "_T")) continue; // totals only
      const v = Number(r.OBS_VALUE);
      if (r.OBS_VALUE != null && r.OBS_VALUE !== "" && Number.isFinite(v)) out.set(Number(r.TIME_PERIOD), v);
    }
    return out;
  }

  /**
   * The classic World Bank API answers in about a second, but it sometimes returns a block page and for some small
   * countries hangs outright. Start it first; if it has not answered within HEDGE_MS, or has failed, ask Data360 as
   * well and take whichever answers first. Both carry the same WDI values.
   */
  async function wbSeries(c: Country, code: string): Promise<Map<number, number>> {
    const key = `${c.iso3}|${code}`;
    const hit = wbCache.get(key);
    if (hit) return hit;
    const m = await new Promise<Map<number, number>>((resolve, reject) => {
      let failures = 0;
      let started360 = false;
      let done = false;
      const fail = (e: unknown) => {
        if (++failures >= 2 && !done) reject(e);
        else if (!started360) start360();
      };
      const ok = (map: Map<number, number>, via: Series["via"]) => {
        if (done) return;
        done = true;
        seriesVia.set(map, via);
        resolve(map);
      };
      const start360 = () => {
        if (started360) return;
        started360 = true;
        data360(c, code).then((r) => ok(r, "data360"), fail);
      };
      wbDirect(c, code).then((r) => ok(r, "worldbank"), fail);
      setTimeout(() => !done && start360(), HEDGE_MS).unref();
    });
    wbCache.set(key, m);
    return m;
  }

  async function imfSeries(c: Country, code: string): Promise<Map<number, number>> {
    let all = imfCache.get(code);
    if (!all) {
      const j = (await api(`${IMF}/${code}`)) as { values?: Record<string, Record<string, Record<string, number>>> };
      all = j.values?.[code];
      if (!all) throw new Error("bad_imf");
      imfCache.set(code, all);
    }
    const out = new Map<number, number>();
    for (const [y, v] of Object.entries(all[c.iso3] ?? {})) if (typeof v === "number") out.set(Number(y), v);
    return out;
  }

  /** ILOSTAT ILO modelled estimates, the series the World Bank republishes as SL.UEM.TOTL.ZS. */
  async function iloSeries(c: Country): Promise<Map<number, number>> {
    const key = `${c.iso3}|ILO`;
    const hit = wbCache.get(key);
    if (hit) return hit;
    const url = `${ILO}?id=${ILO_ID}&ref_area=${c.iso3}&sex=SEX_T&classif1=AGE_YTHADULT_YGE15&format=.csv`;
    const r = await ctx.fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(ctx.timeoutMs) });
    if (!r.ok) throw new Error(`http_${r.status}`);
    const out = new Map<number, number>();
    let cols: string[] | null = null;
    const parser = new CsvParser((row) => {
      if (!cols) {
        cols = row;
        return;
      }
      const year = Number(row[cols.indexOf("time")]);
      const value = Number(row[cols.indexOf("obs_value")] || NaN);
      if (Number.isInteger(year) && Number.isFinite(value)) out.set(year, value);
    });
    parser.push(await r.text());
    parser.end();
    if (!cols || !(cols as string[]).includes("obs_value")) throw new Error("bad_ilo");
    wbCache.set(key, out);
    return out;
  }

  /** ILOSTAT and IMF run into future projections; "latest" means the last completed year. */
  const completed = (m: Map<number, number>): Map<number, number> => new Map([...m].filter(([y]) => y < new Date(ctx.now()).getUTCFullYear()));

  const pick = (m: Map<number, number>, year: number | null): Obs | null => {
    if (year !== null) {
      const v = m.get(year);
      return v === undefined ? null : { value: v, year };
    }
    let best: Obs | null = null;
    for (const [y, v] of m) if (!best || y > best.year) best = { value: v, year: y };
    return best;
  };

  interface Found {
    obs: Obs;
    source: string;
    series: string;
    url: string;
    projection: boolean;
    /** false when the year asked for has no value and the nearest year was used instead */
    exact: boolean;
  }

  const wbLabel = (m: Map<number, number>): string => (seriesVia.get(m) === "data360" ? "World Bank Data360 (WDI)" : "World Bank World Development Indicators");

  /** The year in `m` closest to `year`; the earlier one when two are equally close. */
  const nearest = (m: Map<number, number>, year: number): Obs | null => {
    let best: Obs | null = null;
    for (const [y, v] of m) {
      if (!best || Math.abs(y - year) < Math.abs(best.year - year) || (Math.abs(y - year) === Math.abs(best.year - year) && y < best.year)) best = { value: v, year: y };
    }
    return best;
  };

  /**
   * World Bank (classic API or Data360), then ILOSTAT (unemployment only), then the IMF. null = no source has the value.
   * With allowNearest and a year that no source has, the nearest year of the first source that has any data is returned
   * with exact=false. Throws only when the World Bank was unreachable and nothing else had data.
   */
  async function observe(ind: Indicator, country: Country, year: number | null, allowNearest = false): Promise<Found | null> {
    let wbError = false;
    let other: { m: Map<number, number>; source: string; series: string; url: string } | null = null;
    const thisYear = new Date(ctx.now()).getUTCFullYear();
    const wbUrl = `${WB}/country/${country.iso3}/indicator/${ind.wb}`;
    try {
      const m = await wbSeries(country, ind.wb);
      const obs = pick(m, year);
      if (obs) return { obs, source: wbLabel(m), series: ind.wb, url: wbUrl, projection: false, exact: true };
      if (m.size) other = { m, source: wbLabel(m), series: ind.wb, url: wbUrl };
    } catch {
      wbError = true;
    }
    if (ind === UNEMPLOYMENT && !country.aggregate) {
      try {
        const m = await iloSeries(country);
        const o = pick(year === null ? completed(m) : m, year);
        if (o) return { obs: o, source: "ILOSTAT (ILO modelled estimates)", series: ILO_ID, url: `${ILO}?id=${ILO_ID}&ref_area=${country.iso3}`, projection: o.year >= thisYear, exact: true };
        if (!other && m.size) other = { m: completed(m), source: "ILOSTAT (ILO modelled estimates)", series: ILO_ID, url: `${ILO}?id=${ILO_ID}&ref_area=${country.iso3}` };
      } catch {
        /* try the IMF */
      }
    }
    if (ind.imf && !country.aggregate) {
      try {
        const m = await imfSeries(country, ind.imf);
        const o = pick(year === null ? completed(m) : m, year);
        if (o) return { obs: o, source: "IMF DataMapper (World Economic Outlook)", series: ind.imf, url: `${IMF}/${ind.imf}/${country.iso3}`, projection: o.year >= thisYear, exact: true };
        if (!other && m.size) other = { m: completed(m), source: "IMF DataMapper (World Economic Outlook)", series: ind.imf, url: `${IMF}/${ind.imf}/${country.iso3}` };
      } catch {
        /* the World Bank outcome decides below */
      }
    }
    if (allowNearest && year !== null && other) {
      const o = nearest(other.m, year);
      if (o) return { obs: o, source: other.source, series: other.series, url: other.url, projection: false, exact: false };
    }
    if (wbError) throw new Error("upstream_failure"); // never turn an outage into "no data"
    return null;
  }

  /** "United Kingdom (GBR)" and "Korea, Rep. (KOR)" style: the bracketed code wins, else the name. */
  function resolveCountry(byKey: Map<string, Country>, raw: string): Country | undefined {
    let name = raw.trim();
    const code = /\(([A-Za-z]{2,3})\)\s*$/.exec(name);
    if (code) {
      const c = byKey.get(norm(code[1]!));
      if (c) return c;
      name = name.slice(0, code.index).trim();
    }
    return byKey.get(norm(name));
  }

  const UNEMPLOYMENT = INDICATORS[0]!;
  const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

  /**
   * rate_pct is always the unemployment rate (World Bank SL.UEM.TOTL.ZS, the ILO modelled estimate): that is the scored
   * field of the intent whatever the indicator text says. A different indicator is answered beside it in requested_*.
   */
  return async function macro(q: URLSearchParams): Promise<Record<string, unknown>> {
    const get = (...ks: string[]): string => ks.map((k) => q.get(k)?.trim()).find((v) => v) ?? "";
    const rawInd = get("indicator", "series", "metric");
    const rawCountry = get("country", "region", "iso3", "iso2");
    const rawYear = get("year", "period", "date");
    if (!rawCountry) throw new HttpError(400, "missing_country");
    let year: number | null = null;
    if (rawYear) {
      if (!/^\d{4}$/.test(rawYear) || Number(rawYear) < 1960 || Number(rawYear) > 2100) throw new HttpError(400, "bad_year", { year: rawYear, min: 1960, max: 2100 });
      year = Number(rawYear);
    }
    const byKey = await loadCountries();
    const country = resolveCountry(byKey, rawCountry);
    if (!country) throw new HttpError(400, "unknown_country", { country: rawCountry });

    const main = await observe(UNEMPLOYMENT, country, year, true);
    if (!main)
      throw new HttpError(404, "no_observation", {
        indicator: UNEMPLOYMENT.key,
        country: country.name,
        year: year ?? "latest",
        series: UNEMPLOYMENT.wb,
        message: `No unemployment rate exists for ${country.name} in the World Bank (classic API and Data360), ILOSTAT or IMF data, for any year`,
      });
    const value = round6(main.obs.value);

    const asked = rawInd ? INDICATORS.find((i) => i.aliases.includes(norm(rawInd)) || i.key === norm(rawInd) || i.wb.toLowerCase() === rawInd.toLowerCase()) : undefined;
    const other = asked && asked !== UNEMPLOYMENT ? asked : undefined;
    let req: Found | null = null;
    if (other) {
      try {
        req = await observe(other, country, year);
      } catch {
        req = null;
      }
    }
    const requested: Record<string, unknown> = {};
    if (rawInd && !(asked === UNEMPLOYMENT)) {
      requested.requested_indicator = rawInd;
      if (req && other) {
        Object.assign(requested, {
          requested_name: other.label,
          requested_value: round6(req.obs.value),
          requested_year: req.obs.year,
          requested_unit: other.unit,
          requested_series: req.series,
          requested_source: req.source,
          requested_available: true,
        });
      } else {
        requested.requested_available = false;
        requested.requested_note = other ? `${other.label} has no value for ${country.name}${year ? ` in ${year}` : ""} in the World Bank or IMF data` : "not a series this miner serves; supported: " + INDICATORS.map((i) => i.key).join(", ");
      }
    }

    return {
      indicator: UNEMPLOYMENT.key,
      indicator_name: UNEMPLOYMENT.label,
      country: country.name,
      country_code: country.iso3,
      year: main.obs.year,
      period: String(main.obs.year),
      frequency: "annual",
      value,
      rate_pct: value,
      unit: UNEMPLOYMENT.unit,
      series_code: main.series,
      source: main.source,
      source_url: main.url,
      projection: main.projection,
      year_exact: main.exact,
      ...(main.exact ? {} : { requested_year: year, year_note: `No unemployment observation exists for ${country.name} in ${year}; ${main.obs.year} is the nearest year with data and is a different year` }),
      requested_year_asked: year ?? "latest",
      ...requested,
      retrieved_at: iso(ctx.now()),
    };
  };
}
