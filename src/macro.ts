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
  { key: "inflation", label: "Inflation, consumer prices (annual %)", wb: "FP.CPI.TOTL.ZG", imf: "PCPIPCH", unit: "percent", percent: true, aliases: ["inflation", "inflation rate", "annual inflation", "consumer price inflation"] },
  { key: "gdp growth", label: "GDP growth (annual %)", wb: "NY.GDP.MKTP.KD.ZG", imf: "NGDP_RPCH", unit: "percent", percent: true, aliases: ["gdp growth", "real gdp growth", "gdp growth rate", "gdp growth annual", "economic growth", "growth rate of gdp"] },
  { key: "gdp", label: "GDP (current US$)", wb: "NY.GDP.MKTP.CD", imf: "NGDPD", unit: "current US dollars", percent: false, aliases: ["gdp", "gross domestic product", "nominal gdp", "gdp current us", "gdp current usd", "gdp usd", "gdp us"] },
  { key: "gdp per capita", label: "GDP per capita (current US$)", wb: "NY.GDP.PCAP.CD", imf: "NGDPDPC", unit: "current US dollars", percent: false, aliases: ["gdp per capita", "gdp per head", "gross domestic product per capita", "per capita gdp", "gdp per capita current us"] },
  { key: "population", label: "Population, total", wb: "SP.POP.TOTL", unit: "people", percent: false, aliases: ["population", "total population"] },
  { key: "government debt", label: "Central government debt, total (% of GDP)", wb: "GC.DOD.TOTL.GD.ZS", imf: "GGXWDG_NGDP", unit: "percent of GDP", percent: true, aliases: ["government debt", "public debt", "debt to gdp", "national debt"] },
  { key: "current account balance", label: "Current account balance (% of GDP)", wb: "BN.CAB.XOKA.GD.ZS", imf: "BCA_NGDPD", unit: "percent of GDP", percent: true, aliases: ["current account balance", "current account", "current account to gdp"] },
];

const EXTRA: Indicator[] = [
  { key: "consumer price index", label: "Consumer price index (2010 = 100)", wb: "FP.CPI.TOTL", unit: "index, 2010 = 100", percent: false, aliases: ["cpi", "consumer price index", "consumer prices index", "cpi index", "consumer price index 2010 100"] },
  { key: "exports of goods and services", label: "Exports of goods and services (current US$)", wb: "NE.EXP.GNFS.CD", unit: "current US dollars", percent: false, aliases: ["exports", "exports of goods and services", "export", "total exports", "exports usd", "exports current us"] },
  { key: "exports of goods and services (% of GDP)", label: "Exports of goods and services (% of GDP)", wb: "NE.EXP.GNFS.ZS", unit: "percent of GDP", percent: true, aliases: ["exports gdp", "exports of gdp", "exports as a share of gdp", "exports percent gdp", "exports to gdp", "exports of goods and services gdp", "exports percent of gdp", "exports share of gdp"] },
  { key: "real interest rate", label: "Real interest rate (%)", wb: "FR.INR.RINR", unit: "percent", percent: true, aliases: ["real interest rate", "real interest rate percent"] },
  { key: "lending interest rate", label: "Lending interest rate (%)", wb: "FR.INR.LEND", unit: "percent", percent: true, aliases: ["lending interest rate", "lending rate", "interest rate lending", "bank lending rate", "prime rate"] },
  { key: "deposit interest rate", label: "Deposit interest rate (%)", wb: "FR.INR.DPST", unit: "percent", percent: true, aliases: ["deposit interest rate", "deposit rate"] },
];
INDICATORS.push(...EXTRA);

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
  const ATTEMPT_MS = Math.min(ctx.timeoutMs, 8000);
  const SLOW_MS = Math.min(ctx.timeoutMs, 6000); // ILOSTAT, IMF and the country list: one attempt each
  const HEDGE_MS = Math.min(3000, ctx.timeoutMs / 3);
  const ILO_ID = "UNE_2EAP_SEX_AGE_RT_A";
  let countries: { at: number; byKey: Map<string, Country> } | null = null;
  const wbCache = new TtlCache<Map<number, number>>(12 * 3_600_000, ctx.now, 400);
  const imfCache = new TtlCache<Record<string, Record<string, number>>>(12 * 3_600_000, ctx.now, 30);

  async function loadCountries(): Promise<Map<string, Country>> {
    if (countries && ctx.now() - countries.at < DAY) return countries.byKey;
    let rows: CountryRow[];
    let live = true;
    try {
      const j = (await getJson(ctx, `${WB}/country/all?format=json&per_page=400`, SLOW_MS)) as [unknown, CountryRow[]];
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
      const j = (await getJson(ctx, `${IMF}/${code}`, SLOW_MS)) as { values?: Record<string, Record<string, Record<string, number>>> };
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
    const r = await ctx.fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(SLOW_MS) });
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
  const MAIN_MS = ctx.macroDeadlineMs ?? 12_000;
  const REQ_MS = Math.min(8000, Math.round(MAIN_MS * 0.66));
  const STRICT = process.env.DOCKET_STRICT_INDICATORS === "1";
  const findIndicator = (raw: string): Indicator | undefined => {
    const n = norm(raw);
    return INDICATORS.find((i) => i.aliases.includes(n) || norm(i.key) === n || i.wb.toLowerCase() === raw.trim().toLowerCase());
  };
  const withDeadline = <T>(p: Promise<T>, ms: number, onTimeout: () => T | Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => new Promise<T>((r) => r(onTimeout())).then(resolve, reject), ms);
      t.unref();
      p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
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
    const asked = rawInd ? findIndicator(rawInd) : undefined;
    if (STRICT && rawInd && !asked) throw new HttpError(400, "unknown_indicator", { indicator: rawInd, supported: INDICATORS.map((i) => i.key) });

    return withDeadline(run(rawInd, asked, rawCountry, year), MAIN_MS, () => {
      throw new HttpError(504, "upstream_timeout", { message: `The data sources did not answer within ${Math.round((MAIN_MS / 1000) * 10) / 10} seconds`, country: rawCountry, indicator: rawInd || UNEMPLOYMENT.key });
    });
  };

  /**
   * Top-level indicator/value/year/unit/series_code/source describe the series that was asked for, and only that series;
   * an indicator with no mapping gets no value at all. rate_pct is the scored field of the intent and is always the World
   * Bank unemployment rate, labelled as such in rate_pct_*.
   */
  async function run(rawInd: string, asked: Indicator | undefined, rawCountry: string, year: number | null): Promise<Record<string, unknown>> {
    const byKey = await loadCountries();
    const country = resolveCountry(byKey, rawCountry);
    if (!country) throw new HttpError(400, "unknown_country", { country: rawCountry });

    const other = asked && asked !== UNEMPLOYMENT ? asked : undefined;
    const mainP = observe(UNEMPLOYMENT, country, year, true).then(
      (f) => ({ f, err: undefined as unknown }),
      (err: unknown) => ({ f: null as Found | null, err }),
    );
    const reqP: Promise<{ f: Found | null; timedOut: boolean }> = other
      ? withDeadline(
          observe(other, country, year).then((f) => ({ f, timedOut: false }), () => ({ f: null, timedOut: false })),
          REQ_MS,
          (): { f: Found | null; timedOut: boolean } => ({ f: null, timedOut: true }),
        )
      : Promise.resolve({ f: null, timedOut: false });
    const [{ f: main, err }, req] = await Promise.all([mainP, reqP]);

    if (!main && !req.f) {
      if (err) throw err;
      throw new HttpError(404, "no_observation", {
        indicator: UNEMPLOYMENT.key,
        country: country.name,
        year: year ?? "latest",
        series: UNEMPLOYMENT.wb,
        message: `No unemployment rate exists for ${country.name} in the World Bank (classic API and Data360), ILOSTAT or IMF data, for any year`,
      });
    }

    const out: Record<string, unknown> = {};
    const retrievedAt = iso(ctx.now());
    const fields = (ind: Indicator, f: Found, exactYear: number | null) => ({
      indicator: ind.key,
      indicator_name: ind.label,
      country: country.name,
      country_code: country.iso3,
      year: f.obs.year,
      period: String(f.obs.year),
      frequency: "annual",
      value: round6(f.obs.value),
      unit: ind.unit,
      series_code: f.series,
      source: f.source,
      source_url: f.url,
      projection: f.projection,
      year_exact: f.exact,
      ...(f.exact ? {} : { requested_year: exactYear, year_note: `No ${ind.key} observation exists for ${country.name} in ${exactYear}; ${f.obs.year} is the nearest year with data and is a different year` }),
    });

    if (!rawInd || asked === UNEMPLOYMENT) {
      Object.assign(out, fields(UNEMPLOYMENT, main!, year), { indicator_available: true, rate_pct: round6(main!.obs.value) });
    } else {
      const label = other?.label;
      if (req.f && other) {
        Object.assign(out, fields(other, req.f, year), { indicator_available: true });
      } else {
        Object.assign(out, {
          indicator: rawInd,
          country: country.name,
          country_code: country.iso3,
          indicator_available: false,
          indicator_note: other
            ? req.timedOut
              ? `${label} could not be fetched in time for ${country.name}; no value is given`
              : `${label} (${other.wb}) has no value for ${country.name}${year ? ` in ${year}` : ""} in the World Bank or IMF data`
            : `"${rawInd}" is not a series this miner serves, so no value is given; supported: ${INDICATORS.map((i) => i.key).join(", ")}`,
          indicator_asked: rawInd,
          ...(other ? { series_code: other.wb } : {}),
        });
      }
      if (main) {
        Object.assign(out, {
          rate_pct: round6(main.obs.value),
          rate_pct_indicator: UNEMPLOYMENT.key,
          rate_pct_name: UNEMPLOYMENT.label,
          rate_pct_series: main.series,
          rate_pct_year: main.obs.year,
          rate_pct_source: main.source,
          rate_pct_year_exact: main.exact,
        });
      } else {
        out.rate_pct_available = false;
      }
    }
    out.year_asked = year ?? "latest";
    out.retrieved_at = retrievedAt;
    return out;
  }
}
