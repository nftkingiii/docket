import { type Ctx, getJson, HttpError, iso, TtlCache } from "./core.ts";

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

export function createMacro(ctx: Ctx) {
  const WB = "https://api.worldbank.org/v2";
  const IMF = "https://www.imf.org/external/datamapper/api/v1";
  let countries: { at: number; byKey: Map<string, Country> } | null = null;
  const wbCache = new TtlCache<Map<number, number>>(6 * 3_600_000, ctx.now, 600);
  const imfCache = new TtlCache<Record<string, Record<string, number>>>(12 * 3_600_000, ctx.now, 30);

  async function loadCountries(): Promise<Map<string, Country>> {
    if (countries && ctx.now() - countries.at < DAY) return countries.byKey;
    const j = (await getJson(ctx, `${WB}/country/all?format=json&per_page=400`)) as [unknown, { id: string; iso2Code: string; name: string; region: { id: string } }[]];
    const rows = Array.isArray(j) ? j[1] : null;
    if (!rows?.length) throw new Error("bad_country_list");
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
    countries = { at: ctx.now(), byKey };
    return byKey;
  }

  async function wbSeries(c: Country, code: string): Promise<Map<number, number>> {
    const key = `${c.iso3}|${code}`;
    const hit = wbCache.get(key);
    if (hit) return hit;
    // no date= parameter: the World Bank firewall rejects it for some clients, and the whole series is small
    const j = (await getJson(ctx, `${WB}/country/${c.iso3}/indicator/${code}?format=json&per_page=100`)) as [unknown, { date: string; value: number | null }[] | null];
    const rows = Array.isArray(j) ? j[1] : null;
    const out = new Map<number, number>();
    for (const r of rows ?? []) if (typeof r.value === "number" && Number.isFinite(r.value)) out.set(Number(r.date), r.value);
    wbCache.set(key, out);
    return out;
  }

  async function imfSeries(c: Country, code: string): Promise<Map<number, number>> {
    let all = imfCache.get(code);
    if (!all) {
      const j = (await getJson(ctx, `${IMF}/${code}`)) as { values?: Record<string, Record<string, Record<string, number>>> };
      all = j.values?.[code];
      if (!all) throw new Error("bad_imf");
      imfCache.set(code, all);
    }
    const out = new Map<number, number>();
    for (const [y, v] of Object.entries(all[c.iso3] ?? {})) if (typeof v === "number") out.set(Number(y), v);
    return out;
  }

  const pick = (m: Map<number, number>, year: number | null): Obs | null => {
    if (year !== null) {
      const v = m.get(year);
      return v === undefined ? null : { value: v, year };
    }
    let best: Obs | null = null;
    for (const [y, v] of m) if (!best || y > best.year) best = { value: v, year: y };
    return best;
  };

  return async function macro(q: URLSearchParams): Promise<Record<string, unknown>> {
    const get = (...ks: string[]): string => ks.map((k) => q.get(k)?.trim()).find((v) => v) ?? "";
    const rawInd = get("indicator", "series", "metric");
    const rawCountry = get("country", "region", "iso3", "iso2");
    const rawYear = get("year", "period", "date");
    if (!rawInd) throw new HttpError(400, "missing_indicator", { supported: INDICATORS.map((i) => i.key).join(", ") });
    if (!rawCountry) throw new HttpError(400, "missing_country");
    const ind = INDICATORS.find((i) => i.aliases.includes(norm(rawInd)) || i.key === norm(rawInd) || i.wb.toLowerCase() === rawInd.toLowerCase());
    if (!ind) throw new HttpError(400, "unknown_indicator", { indicator: rawInd, supported: INDICATORS.map((i) => i.key).join(", ") });
    let year: number | null = null;
    if (rawYear) {
      if (!/^\d{4}$/.test(rawYear) || Number(rawYear) < 1960 || Number(rawYear) > 2100) throw new HttpError(400, "bad_year", { year: rawYear, min: 1960, max: 2100 });
      year = Number(rawYear);
    }

    const byKey = await loadCountries();
    const country = byKey.get(norm(rawCountry));
    if (!country) throw new HttpError(400, "unknown_country", { country: rawCountry });

    let obs: Obs | null = null;
    let source = "World Bank World Development Indicators";
    let series = ind.wb;
    let sourceUrl = `${WB}/country/${country.iso3}/indicator/${ind.wb}`;
    let wbError = false;
    try {
      obs = pick(await wbSeries(country, ind.wb), year);
    } catch {
      wbError = true;
    }
    let projection = false;
    if (!obs && ind.imf && !country.aggregate) {
      try {
        const o = pick(await imfSeries(country, ind.imf), year);
        if (o) {
          obs = o;
          source = "IMF DataMapper (World Economic Outlook)";
          series = ind.imf;
          sourceUrl = `${IMF}/${ind.imf}/${country.iso3}`;
          projection = o.year >= new Date(ctx.now()).getUTCFullYear();
        }
      } catch {
        /* the World Bank outcome decides below */
      }
    }
    if (!obs && wbError) throw new Error("upstream_failure"); // never turn an outage into "no data"
    if (!obs) throw new HttpError(404, "no_observation", { indicator: ind.key, country: country.name, year: year ?? "latest", series: ind.wb });

    const value = Math.round(obs.value * 1e6) / 1e6;
    return {
      indicator: ind.key,
      indicator_name: ind.label,
      country: country.name,
      country_code: country.iso3,
      year: obs.year,
      period: String(obs.year),
      frequency: "annual",
      value,
      ...(ind.percent ? { rate_pct: value } : {}),
      unit: ind.unit,
      series_code: series,
      source,
      source_url: sourceUrl,
      projection,
      requested_year: year ?? "latest",
      retrieved_at: iso(ctx.now()),
    };
  };
}
