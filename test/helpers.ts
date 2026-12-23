import { createApp } from "../src/app.ts";
import type { Ctx } from "../src/core.ts";

export type Route = [RegExp, (url: string, init?: RequestInit) => Response | Promise<Response>];
export const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
export const text = (s: string, status = 200) => new Response(s, { status });

const OFAC = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
const nul = "-0- ";

export const ETH = "0x252a8bd2319d8a555b872990601221b3a2053bce";
export const TRX = "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81";

const SDN = [
  `35096,"PUTIN, Vladimir Vladimirovich","individual","RUSSIA-EO14024",${nul},${nul},${nul},${nul},${nul},${nul},${nul},"DOB 07 Oct 1952; POB Saint Petersburg, Russia; nationality Russia; Gender Male."`,
  `1,"QADHAFI, Muammar Mohammed Abu Minyar","individual","LIBYA2",${nul},${nul},${nul},${nul},${nul},${nul},${nul},"DOB 07 Jun 1942; nationality Libya."`,
  `4632,"BANK MARKAZI JOMHOURI ISLAMI IRAN",${nul},"IRAN] [SDGT",${nul},${nul},${nul},${nul},${nul},${nul},${nul},"Additional Sanctions Information - Subject to Secondary Sanctions; Digital Currency Address - ETH ${ETH}; alt. Digital Currency Address - TRX ${TRX};\nSecondary sanctions risk: section 1(b)."`,
  `9001,"GAXIOLA GARCIA, Maria Elena","individual","SDNTK",${nul},${nul},${nul},${nul},${nul},${nul},${nul},"DOB 1970."`,
].join("\r\n");
const ALT = [`35096,1,"aka","PUTIN, Vladimir",${nul}`, `1,2,"aka","GADHAFI, Mu'ammar",${nul}`].join("\r\n");
const ADD = [`35096,1,${nul},"Moscow","Russia",${nul}`, `1,2,${nul},"Tripoli","Libya",${nul}`].join("\r\n");
const CONS_PRIM = `9640,"ABU TEIR, Mohammed","individual","NS-PLC",${nul},${nul},${nul},${nul},${nul},${nul},${nul},"DOB 1951; POB Umm Tuba."`;

const UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST dateGenerated="2026-12-17T00:00:03.694Z"><INDIVIDUALS>
<INDIVIDUAL><DATAID>1</DATAID><FIRST_NAME>JOSEPH</FIRST_NAME><SECOND_NAME>KONY</SECOND_NAME><UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>UGi.001</REFERENCE_NUMBER>
<NATIONALITY><VALUE>Uganda</VALUE></NATIONALITY>
<INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Joseph Rao Kony</ALIAS_NAME></INDIVIDUAL_ALIAS>
<INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME>Lord</ALIAS_NAME></INDIVIDUAL_ALIAS>
<INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><YEAR>1964</YEAR></INDIVIDUAL_DATE_OF_BIRTH>
</INDIVIDUAL></INDIVIDUALS><ENTITIES></ENTITIES></CONSOLIDATED_LIST>`;

const UK_HEAD = "Last Updated,Unique ID,Name 1,Name 2,Name 6,Name type,Alias strength,Name non-latin script,Regime Name,Designation Type,Other Information,D.O.B,Nationality(/ies),Address Country";
const UK_CSV = [
  "Report Date: 17-Dec-2026",
  UK_HEAD,
  `04/08/2026,RUS0251,Vladimir,Vladimirovich,PUTIN,Primary Name,,,The Russia (Sanctions) (EU Exit) Regulations 2019,Individual,"Line one\nline two, with ""quotes""",07/10/1952,Russia,Russia`,
  `04/08/2026,RUS0251,Vladimir,,PUTIN,Alias,Strong,Владимир Путин,The Russia (Sanctions) (EU Exit) Regulations 2019,Individual,,07/10/1952,Russia,`,
  `04/08/2026,SYR0001,Bashar,,AL-ASSAD,Primary Name,,بشار الأسد,Syria,Individual,,11/09/1965,Syria,`,
].join("\n");

export const WB_COUNTRIES = [
  { id: "DEU", iso2Code: "DE", name: "Germany", region: { id: "ECS" } },
  { id: "USA", iso2Code: "US", name: "United States", region: { id: "NAC" } },
  { id: "GBR", iso2Code: "GB", name: "United Kingdom", region: { id: "ECS" } },
  { id: "KOR", iso2Code: "KR", name: "Korea, Rep.", region: { id: "EAS" } },
  { id: "PRK", iso2Code: "KP", name: "Korea, Dem. People's Rep.", region: { id: "EAS" } },
  { id: "AUS", iso2Code: "AU", name: "Australia", region: { id: "EAS" } },
  { id: "LKA", iso2Code: "LK", name: "Sri Lanka", region: { id: "SAS" } },
  { id: "TUR", iso2Code: "TR", name: "Turkiye", region: { id: "ECS" } },
  { id: "SEN", iso2Code: "SN", name: "Senegal", region: { id: "SSF" } },
  { id: "GHA", iso2Code: "GH", name: "Ghana", region: { id: "SSF" } },
  { id: "NGA", iso2Code: "NG", name: "Nigeria", region: { id: "SSF" } },
  { id: "BRA", iso2Code: "BR", name: "Brazil", region: { id: "LCN" } },
  { id: "IND", iso2Code: "IN", name: "India", region: { id: "SAS" } },
  { id: "DMA", iso2Code: "DM", name: "Dominica", region: { id: "LCN" } },
  { id: "WLD", iso2Code: "1W", name: "World", region: { id: "NA" } },
];
export const d360 = (rows: [string, string | null][]) => json({ count: rows.length, value: rows.map(([TIME_PERIOD, OBS_VALUE]) => ({ TIME_PERIOD, OBS_VALUE, SEX: "_T", AGE: "_T", URBANISATION: "_T" })) });
const wbSeries = (rows: [string, number | null][]) => json([{ page: 1, pages: 1, per_page: 100, total: rows.length }, rows.map(([date, value]) => ({ date, value }))]);

let senFails = 1; // the first Senegal request times out; the retry succeeds
export const NOW0 = Date.parse("2026-12-17T12:00:00Z");

export interface Harness {
  app: ReturnType<typeof createApp>;
  ctx: Ctx;
  calls: string[];
  clock: { now: number };
  /** make every request to a URL pattern fail with the given status */
  breakAll: (on: boolean) => void;
}

export function mkApp(extra: Route[] = []): Harness {
  const calls: string[] = [];
  const clock = { now: NOW0 };
  let broken = false;
  const routes: Route[] = [
    ...extra,
    [/exports\/SDN\.CSV/, (_u, init) => (init?.method === "HEAD" ? new Response(null, { headers: { "last-modified": "Thu, 17 Dec 2026 19:33:07 GMT" } }) : text(SDN))],
    [/exports\/ALT\.CSV/, () => text(ALT)],
    [/exports\/ADD\.CSV/, () => text(ADD)],
    [/exports\/CONS_PRIM\.CSV/, (_u, init) => (init?.method === "HEAD" ? new Response(null, { headers: { "last-modified": "Thu, 17 Dec 2026 19:00:00 GMT" } }) : text(CONS_PRIM))],
    [/exports\/CONS_ALT\.CSV/, () => text("")],
    [/exports\/CONS_ADD\.CSV/, () => text("")],
    [/scsanctions\.un\.org/, () => text(UN_XML)],
    [/sanctionslist\.fcdo\.gov\.uk/, () => text(UK_CSV)],
    [/webgate\.ec\.europa\.eu/, () => text("<html>Server temporarily unavailable</html>", 200)],
    [/worldbank\.org\/v2\/country\/all/, () => json([{ page: 1, total: 6 }, WB_COUNTRIES])],
    [/country\/DEU\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 3.711], ["2024", 3.4], ["2023", null]])],
    [/country\/DEU\/indicator\/FP\.CPI\.TOTL\.ZG/, () => wbSeries([["2025", null], ["2024", 2.26]])],
    [/country\/USA\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 4.1], ["2024", 4.046]])],
  [/country\/AUS\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 4.2], ["2024", 4.0]])],
  [/country\/AUS\/indicator\/FP\.CPI\.TOTL\.ZG/, () => wbSeries([["2025", 3.2], ["2024", 3.2]])],
  [/country\/LKA\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2023", 4.7], ["2022", 5.1]])],
  [/country\/LKA\/indicator\/NY\.GDP\.MKTP\.KD\.ZG/, () => wbSeries([["2023", -2.3], ["2022", -7.3]])],
  [/country\/TUR\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2022", 10.5], ["2021", 12]])],
  [/country\/TUR\/indicator\/FP\.CPI\.TOTL\.ZG/, () => wbSeries([["2022", 72.3], ["2021", 19.6]])],
  [/country\/SEN\/indicator\/SL\.UEM\.TOTL\.ZS/, () => (senFails-- > 0 ? new Response("slow", { status: 504 }) : wbSeries([["2018", 3.453], ["2017", 3.1]]))],
  [/data360api.*REF_AREA=SEN/, () => d360([["2018", "3.453"], ["2017", "3.1"]])],
  [/country\/GBR\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 4.746], ["2024", 4.3]])],
  [/country\/KOR\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 2.8], ["2022", 2.857]])],
  // Ghana: the classic World Bank API hangs until aborted; Data360 answers
  [/country\/GHA\/indicator/, (_u, init) => new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))],
  [/data360api.*REF_AREA=GHA/, () => d360([["2023", "3.9"], ["2022", "4.7"], ["2021", null as unknown as string]])],
  // Dominica: no unemployment series anywhere
  [/country\/DMA\/indicator/, () => wbSeries([["2014", null], ["2013", null]])],
  [/data360api.*REF_AREA=DMA/, () => d360([])],
  [/rplumber\.ilo\.org.*ref_area=DMA/, () => new Response("ref_area,source,indicator,sex,classif1,time,obs_value,obs_status\n")],
    [/country\/WLD\/indicator\/SL\.UEM\.TOTL\.ZS/, () => wbSeries([["2025", 4.9]])],
    [/datamapper\/api\/v1\/LUR/, () => json({ values: { LUR: { DEU: { "2025": 3.8, "2026": 4.0, "2031": 2.9 } } } })],
  ];
  const ctx: Ctx = {
    now: () => clock.now,
    timeoutMs: 1000,
    listTimeoutMs: 1000,
    retryDelayMs: 0,
    fetch: async (url, init) => {
      calls.push(url);
      if (broken) return new Response("down", { status: 503 });
      for (const [re, f] of routes) if (re.test(url)) return f(url, init);
      return new Response("not found", { status: 404 });
    },
  };
  return { app: createApp(ctx), ctx, calls, clock, breakAll: (on) => (broken = on) };
}

export const q = (s: string) => new URLSearchParams(s);
export { UK_CSV };
