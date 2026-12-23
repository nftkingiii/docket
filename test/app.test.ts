import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { CsvParser } from "../src/csv.ts";
import { ALL_SOURCES, parseEu } from "../src/lists.ts";
import { SanctionsStore } from "../src/store.ts";
import { looksLikeAddress, scoreNames, skeleton, tokenize } from "../src/names.ts";
import { ETH, json, mkApp, q, TRX } from "./helpers.ts";

const H = 3_600_000;

// ------------------------------------------------------------------ sanctions

test("an exact SDN name matches, with score, entry, programme, date of birth, country and list dates", async () => {
  const { app } = mkApp();
  const r = await app("/sanctions", q("name=Vladimir Putin"));
  assert.equal(r.status, 200);
  const b = r.body as any;
  assert.equal(b.matched, true);
  assert.equal(b.match_score, 1);
  assert.equal(b.best_match, "PUTIN, Vladimir Vladimirovich");
  assert.equal(b.best_match_list, "OFAC SDN");
  assert.equal(b.programme, "RUSSIA-EO14024");
  assert.equal(b.date_of_birth, "07 Oct 1952");
  assert.match(b.country, /Russia/);
  assert.ok(b.matches.length >= 2, "OFAC SDN and the UK list both name him");
  assert.ok(b.lists.includes("OFAC SDN (2026-12-17)"));
  assert.ok(b.lists.includes("UN Security Council (2026-12-17)"));
  assert.ok(b.lists.includes("UK Sanctions List (17-Dec-2026)"));
  assert.equal(b.lists_unavailable, "EU Consolidated", "the EU endpoint is down in this fixture and says so");
  assert.match(b.answer, /^Matched:/);
  assert.ok(b.confidence >= 0.95);
  assert.ok(b.reason.length > 10);
});

test("a transliteration near-match is caught: Moammar Kadhafi against QADHAFI, Muammar", async () => {
  const { app } = mkApp();
  const r = await app("/sanctions", q("name=Moammar Kadhafi"));
  const b = r.body as any;
  assert.equal(b.matched, true);
  assert.equal(b.best_match, "QADHAFI, Muammar Mohammed Abu Minyar");
  assert.ok(b.match_score >= 0.9 && b.match_score < 1, `score ${b.match_score}`);
  assert.equal(b.programme, "LIBYA2");
  // Cyrillic and Arabic script match the Latin listing through romanisation
  const cy = (await app("/sanctions", q("name=Владимир Путин"))).body as any;
  assert.equal(cy.matched, true);
  const ar = (await app("/sanctions", q("name=بشار الأسد"))).body as any;
  assert.equal(ar.matched, true);
  assert.equal(ar.best_match_list, "UK Sanctions List");
});

test("a clean name is not matched, and neither is a common name that only partly overlaps a listing", async () => {
  const { app } = mkApp();
  const clean = (await app("/sanctions", q("name=John Smith"))).body as any;
  assert.equal(clean.matched, false);
  assert.equal(clean.match_score, 0);
  assert.equal(clean.matches.length, 0);
  assert.match(clean.answer, /^No match:/);
  assert.ok(clean.confidence >= 0.8);
  const single = (await app("/sanctions", q("name=Muammar"))).body as any;
  assert.equal(single.matched, false, "one word does not match a listing of several words");
  const garcia = (await app("/sanctions", q("name=Maria Garcia"))).body as any;
  assert.equal(garcia.matched, false, "a second surname alone is only a possible match");
  assert.equal(garcia.possible_matches[0].listed_name, "GAXIOLA GARCIA, Maria Elena");
});

test("a conflicting date of birth turns a name hit into a possible match", async () => {
  const { app } = mkApp();
  const same = (await app("/sanctions", q("name=Vladimir Putin&dob=1952-10-07"))).body as any;
  assert.equal(same.matched, true);
  assert.equal(same.matches[0].dob_match, true);
  const other = (await app("/sanctions", q("name=Vladimir Putin&dob=1990"))).body as any;
  assert.equal(other.matched, false);
  assert.equal(other.possible_matches[0].dob_conflict, true);
});

test("a sanctioned wallet matches exactly in any letter case; a clean wallet does not", async () => {
  const { app } = mkApp();
  const hit = (await app("/sanctions", q(`name=${ETH}`))).body as any;
  assert.equal(hit.query_type, "wallet");
  assert.equal(hit.matched, true);
  assert.equal(hit.match_score, 1);
  assert.equal(hit.best_match, "BANK MARKAZI JOMHOURI ISLAMI IRAN");
  assert.equal(hit.programme, "IRAN; SDGT");
  assert.deepEqual(hit.lists.map((l: string) => l.split(" (")[0]), ["OFAC SDN", "OFAC Consolidated"]);
  assert.match(hit.answer, /^Matched: wallet/);
  const upper = (await app("/sanctions", q(`address=0x${ETH.slice(2).toUpperCase()}`))).body as any;
  assert.equal(upper.matched, true);
  const tron = (await app("/sanctions", q(`name=${TRX}`))).body as any;
  assert.equal(tron.matched, true, "base58 addresses match too");
  const lowerTron = (await app("/sanctions", q(`name=${TRX.toLowerCase()}`))).body as any;
  assert.equal(lowerTron.matched, false, "non-EVM addresses are case-sensitive");
  const clean = (await app("/sanctions", q("name=0x0000000000000000000000000000000000000001"))).body as any;
  assert.equal(clean.matched, false);
  assert.equal(clean.query_type, "wallet");
});

test("a missing or oversized name is refused", async () => {
  const { app } = mkApp();
  assert.equal((await app("/sanctions", q(""))).status, 400);
  assert.equal((await app("/sanctions", q("name=" + "a".repeat(600)))).status, 400);
  const r = await app("/sanctions", q("name=%21%21"));
  assert.equal(r.status, 400);
  assert.equal((r.body as any).error, "name_has_no_letters");
});

test("a stale SDN list is refused: an hour-old copy is served when refresh fails, a day-old one is not", async () => {
  const h = mkApp();
  assert.equal(((await h.app("/sanctions", q("name=Vladimir Putin"))).body as any).matched, true);
  h.breakAll(true);

  h.clock.now += 7 * H; // due for refresh (6 h) but still inside the 24 h ceiling
  const before = h.calls.length;
  const ok = await h.app("/sanctions", q("name=Vladimir Putin"));
  await h.app.store.settled(); // the background refresh the request started; every download fails
  assert.equal(ok.status, 200, "failed refresh keeps serving the loaded list");
  assert.ok(h.calls.length > before, "a refresh was attempted");

  h.clock.now += 18 * H; // 25 h since the last good load
  const stale = await h.app("/sanctions", q("name=Vladimir Putin"));
  assert.equal(stale.status, 503);
  assert.equal((stale.body as any).error, "lists_stale");
  const wallet = await h.app("/sanctions", q(`name=${ETH}`));
  assert.equal(wallet.status, 503, "wallets are refused too");

  h.breakAll(false); // upstream recovers; a failed list is retried after 5 minutes, then the next request waits for it
  h.clock.now += 6 * 60_000;
  const back = await h.app("/sanctions", q("name=Vladimir Putin"));
  assert.equal(back.status, 200);
  assert.equal((back.body as any).matched, true);
});

test("lists reload after the refresh interval and new data is used", async () => {
  const h = mkApp();
  await h.app("/sanctions", q("name=x1"));
  const n = h.calls.filter((c) => /exports\/SDN\.CSV/.test(c)).length;
  h.clock.now += 5 * H;
  await h.app("/sanctions", q("name=Vladimir Putin"));
  await h.app.store.settled();
  assert.equal(h.calls.filter((c) => /exports\/SDN\.CSV/.test(c)).length, n, "no reload inside 6 h");
  h.clock.now += 2 * H;
  await h.app("/sanctions", q("name=Vladimir Putin"));
  await h.app.store.settled();
  assert.ok(h.calls.filter((c) => /exports\/SDN\.CSV/.test(c)).length > n, "reload after 6 h");
});

test("right after start, a slow list does not hold up answers: they come from what is loaded and name what is missing", async () => {
  const { UK_CSV: uk } = await import("./helpers.ts");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = mkApp([[/sanctionslist\.fcdo\.gov\.uk/, async () => (await gate, new Response(uk))]]);
  const store = new SanctionsStore(h.ctx, ALL_SOURCES, 200);
  const app = createApp(h.ctx, store);
  const t0 = Date.now();
  const r = (await app("/sanctions", q("name=Vladimir Putin"))).body as any;
  assert.ok(Date.now() - t0 < 2000, "did not wait for the UK list");
  assert.equal(r.matched, true);
  assert.match(r.lists_unavailable, /UK Sanctions List/);
  assert.ok(r.lists.some((l: string) => l.startsWith("OFAC SDN")));
  release();
  await store.settled();
  const after = (await app("/sanctions", q("name=Vladimir Putin"))).body as any;
  assert.ok(after.lists.some((l: string) => l.startsWith("UK Sanctions List")), "the UK list joins when it arrives");
});

test("a dropped connection on a list download is retried once, so a transient network error does not leave the list out", async () => {
  let n = 0;
  const h = mkApp([[/exports\/ALT\.CSV/, () => { if (n++ === 0) throw new TypeError("fetch failed"); return new Response("1,2,\"aka\",\"GADHAFI, Mu'ammar\",-0-"); }]]);
  const b = (await h.app("/sanctions", q("name=Vladimir Putin"))).body as any;
  assert.equal(b.matched, true);
  assert.ok(n >= 2, "the failed download was retried");
  assert.ok(b.lists.some((l: string) => l.startsWith("OFAC SDN")));
});

test("the OFAC list that cannot load at all leaves no answer rather than a guess", async () => {
  const h = mkApp([[/exports\/SDN\.CSV/, () => new Response("nope", { status: 500 })]]);
  const r = await h.app("/sanctions", q("name=Vladimir Putin"));
  assert.equal(r.status, 503);
});

// ------------------------------------------------------------------ macro

test("unemployment: latest and a given year, with value, period, unit and series code, and no date= parameter", async () => {
  const { app, calls } = mkApp();
  const r = await app("/macro", q("indicator=unemployment rate&country=Germany"));
  const b = r.body as any;
  assert.equal(r.status, 200);
  assert.equal(b.rate_pct, 3.711);
  assert.equal(b.value, 3.711);
  assert.equal(b.period, "2025");
  assert.equal(b.unit, "percent");
  assert.equal(b.series_code, "SL.UEM.TOTL.ZS");
  assert.match(b.source, /World Bank/);
  assert.match(b.answer, /3\.711/);
  assert.ok(b.confidence >= 0.9);
  const y = (await app("/macro", q("indicator=unemployment rate&country=DE&year=2024"))).body as any;
  assert.equal(y.rate_pct, 3.4);
  assert.equal(y.year, 2024);
  assert.ok(calls.filter((c) => c.includes("worldbank.org")).every((c) => !c.includes("date=")), "the World Bank firewall blocks date=");
  const us = (await app("/macro", q("indicator=Unemployment&country=usa"))).body as any;
  assert.equal(us.country, "United States");
  assert.equal(us.rate_pct, 4.1);
  const kr = (await app("/macro", q("indicator=unemployment rate&country=World"))).body as any;
  assert.equal(kr.country_code, "WLD");
});

test("the top-level fields describe the series asked for; rate_pct stays the labelled unemployment rate (the five validator inputs)", async () => {
  const { app } = mkApp();
  const us = (await app("/macro", q("country=US&indicator=T10Y2Y&year=2024"))).body as any;
  assert.equal(us.rate_pct, 4.046, "the scored field is still the unemployment rate");
  assert.equal(us.rate_pct_indicator, "unemployment rate");
  assert.equal(us.rate_pct_series, "SL.UEM.TOTL.ZS");
  assert.equal(us.indicator_available, false);
  assert.equal(us.value, undefined, "an unmapped indicator gets no value");
  assert.equal(us.series_code, undefined, "and no other series is presented as the answer");
  assert.equal(us.indicator, "T10Y2Y");
  assert.match(us.answer, /^No value for "T10Y2Y"/);
  assert.match(us.answer, /not the series you asked about/);

  const au = (await app("/macro", q("country=AUS&indicator=inflation"))).body as any;
  assert.equal(au.rate_pct, 4.2, "latest year, unemployment, not inflation");
  assert.equal(au.rate_pct_year, 2025);
  assert.equal(au.indicator, "inflation");
  assert.equal(au.value, 3.2);
  assert.equal(au.series_code, "FP.CPI.TOTL.ZG");
  assert.equal(au.indicator_available, true);
  assert.match(au.answer, /^Inflation, consumer prices/);

  const sn = (await app("/macro", q("country=Senegal&indicator=unemployment rate&year=2018"))).body as any;
  assert.equal(sn.rate_pct, 3.453, "the first World Bank call fails and is retried");
  assert.equal(sn.value, 3.453);
  assert.equal(sn.rate_pct_indicator, undefined, "no separate label when unemployment itself was asked");

  const lk = (await app("/macro", q("country=Sri Lanka&indicator=gdp growth&year=2023"))).body as any;
  assert.equal(lk.rate_pct, 4.7);
  assert.equal(lk.value, -2.3);
  assert.equal(lk.series_code, "NY.GDP.MKTP.KD.ZG");

  const tr = (await app("/macro", q("country=T\u00fcrkiye&indicator=inflation&year=2022"))).body as any;
  assert.equal(tr.rate_pct, 10.5);
  assert.equal(tr.value, 72.3);
  assert.match(tr.answer, /72\.3/);
});

// the series each indicator name must resolve to, and a value that identifies it in the fixtures
const SPREAD: [string, string, string][] = [
  ["GDP", "NY.GDP.MKTP.CD", "gdp"],
  ["gdp growth", "NY.GDP.MKTP.KD.ZG", "gdp growth"],
  ["GDP per capita", "NY.GDP.PCAP.CD", "gdp per capita"],
  ["inflation", "FP.CPI.TOTL.ZG", "inflation"],
  ["CPI", "FP.CPI.TOTL", "consumer price index"],
  ["unemployment", "SL.UEM.TOTL.ZS", "unemployment rate"],
  ["population", "SP.POP.TOTL", "population"],
  ["lending interest rate", "FR.INR.LEND", "lending interest rate"],
  ["real interest rate", "FR.INR.RINR", "real interest rate"],
  ["government debt", "GC.DOD.TOTL.GD.ZS", "government debt"],
  ["exports", "NE.EXP.GNFS.CD", "exports of goods and services"],
  ["exports % of gdp", "NE.EXP.GNFS.ZS", "exports of goods and services (% of GDP)"],
];

test("every indicator name returns the series that was asked for, for several countries, and Nigeria GDP 2023 is not unemployment", async () => {
  const h = mkApp([[/country\/(NGA|BRA|IND)\/indicator\/([A-Z0-9.]+)/, (u) => {
    const m = /country\/(NGA|BRA|IND)\/indicator\/([A-Z0-9.]+)/.exec(u)!;
    // a value that encodes country and series so a mix-up cannot go unnoticed
    const seed = [...m[1]! + m[2]!].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 100003, 7);
    return json([{ page: 1 }, [{ date: "2023", value: seed }, { date: "2022", value: seed - 1 }]]);
  }]]);
  const expected = (iso: string, code: string) => [...iso + code].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 100003, 7);
  const ng = (await h.app("/macro", q("indicator=GDP&country=Nigeria&year=2023"))).body as any;
  assert.equal(ng.series_code, "NY.GDP.MKTP.CD");
  assert.equal(ng.indicator, "gdp");
  assert.equal(ng.value, expected("NGA", "NY.GDP.MKTP.CD"));
  assert.equal(ng.rate_pct_series, "SL.UEM.TOTL.ZS", "unemployment only appears under its own label");
  assert.notEqual(ng.value, ng.rate_pct);
  assert.match(ng.answer, /^GDP \(current US\$\) for Nigeria in 2023/);
  for (const [country, iso] of [["Nigeria", "NGA"], ["Brazil", "BRA"], ["India", "IND"]] as const)
    for (const [ask, code, key] of SPREAD) {
      const r = (await h.app("/macro", q(`indicator=${encodeURIComponent(ask)}&country=${country}&year=2023`))).body as any;
      assert.equal(r.series_code, code, `${ask} for ${country}`);
      assert.equal(r.indicator, key, `${ask} for ${country}`);
      assert.equal(r.value, expected(iso, code), `${ask} for ${country} must hold that series' own value`);
      assert.equal(r.indicator_available, true);
    }
});

test("an indicator with no mapping, or whose series has no value, gives no value and no other series", async () => {
  const { app } = mkApp([[/country\/FRA\/indicator\/NY\.GDP\.MKTP\.CD/, () => json([{ page: 1 }, [{ date: "2020", value: null }]])], [/country\/FRA\/indicator/, () => json([{ page: 1 }, [{ date: "2023", value: 7.5 }]])]]);
  for (const ind of ["happiness index", "bond yields", "gdp deflator", "gdpp", "interest rate", "interest"]) {
    const r = (await app("/macro", q(`indicator=${encodeURIComponent(ind)}&country=Germany&year=2024`))).body as any;
    assert.equal(r.indicator_available, false, ind);
    assert.equal(r.value, undefined, ind);
    assert.equal(r.series_code, undefined, ind);
    assert.equal(r.indicator, ind);
  }
  const empty = (await app("/macro", q("indicator=gdp&country=Germany&year=2023"))).body as any;
  assert.equal(empty.indicator_available, false, "mapped but empty: the nearest year of another series is not substituted either");
  assert.equal(empty.series_code, "NY.GDP.MKTP.CD");
  assert.equal(empty.value, undefined);
  assert.match(empty.indicator_note, /has no value for Germany in 2023/);
});

test("DOCKET_STRICT_INDICATORS=1 refuses an unmapped indicator with a 400", async () => {
  process.env.DOCKET_STRICT_INDICATORS = "1";
  try {
    const { app } = mkApp();
    const r = await app("/macro", q("indicator=happiness index&country=Germany"));
    assert.equal(r.status, 400);
    assert.equal((r.body as any).error, "unknown_indicator");
    assert.equal((await app("/macro", q("indicator=inflation&country=Germany"))).status, 200);
  } finally {
    delete process.env.DOCKET_STRICT_INDICATORS;
  }
});

test("a requested series that hangs does not hold up or break the reply; the whole request has a deadline", async () => {
  const h = mkApp([[/country\/DEU\/indicator\/NY\.GDP\.MKTP\.CD/, () => new Promise<Response>(() => {})], [/data360api.*NY_GDP_MKTP_CD/, () => new Promise<Response>(() => {})]]);
  h.ctx.macroDeadlineMs = 600;
  const app = createApp(h.ctx);
  const t0 = Date.now();
  const r = (await app("/macro", q("indicator=gdp&country=Germany&year=2024"))).body as any;
  assert.ok(Date.now() - t0 < 900, "the requested lookup is cut short");
  assert.equal(r.indicator_available, false);
  assert.match(r.indicator_note, /could not be fetched in time/);
  assert.equal(r.rate_pct, 3.4, "the unemployment rate still arrives");

  const h2 = mkApp([[/country\/DEU\/indicator/, () => new Promise<Response>(() => {})], [/data360api/, () => new Promise<Response>(() => {})], [/rplumber|datamapper/, () => new Promise<Response>(() => {})]]);
  h2.ctx.macroDeadlineMs = 400;
  const t1 = Date.now();
  const e = await createApp(h2.ctx)("/macro", q("indicator=unemployment rate&country=Germany&year=2024"));
  assert.equal(e.status, 504);
  assert.equal((e.body as any).error, "upstream_timeout");
  assert.ok(Date.now() - t1 < 800);
});

test("no year gives the latest unemployment observation and says which year it is", async () => {
  const { app } = mkApp();
  const b = (await app("/macro", q("country=Germany&indicator=unemployment rate"))).body as any;
  assert.equal(b.rate_pct, 3.711);
  assert.equal(b.year, 2025);
  assert.equal(b.year_asked, "latest");
});

test("when the World Bank is down, ILOSTAT answers, and neither fallback ever reports a future year as the latest", async () => {
  const ilo = "ref_area,source,indicator,sex,classif1,time,obs_value,obs_status\nAUS,x,y,SEX_T,a,2029,4.785,\nAUS,x,y,SEX_T,a,2025,4.197,R\nAUS,x,y,SEX_T,a,2023,3.668,R\n";
  const down = () => new Response("<html>5xx Error Page</html>", { status: 502 });
  const { app } = mkApp([[/worldbank\.org/, down], [/rplumber\.ilo\.org.*ref_area=AUS/, () => new Response(ilo)]]);
  const au = (await app("/macro", q("country=AUS&indicator=unemployment rate"))).body as any;
  assert.equal(au.rate_pct, 4.197);
  assert.equal(au.year, 2025, "not the 2029 projection");
  assert.equal(au.series_code, "UNE_2EAP_SEX_AGE_RT_A");
  assert.match(au.source, /ILOSTAT/);
  assert.equal(au.country, "Australia", "the bundled country list covers a World Bank outage");
  const de = (await app("/macro", q("country=Germany&indicator=unemployment rate"))).body as any;
  assert.equal(de.year, 2025, "IMF fallback also stops at the last completed year");
  assert.equal(de.rate_pct, 3.8);
});

test("country names with a bracketed code, as in World Bank listings, resolve", async () => {
  const { app } = mkApp();
  const uk = (await app("/macro", q("country=United Kingdom (GBR)&indicator=unemployment rate"))).body as any;
  assert.equal(uk.country_code, "GBR");
  assert.equal(uk.rate_pct, 4.746);
  const kr = (await app("/macro", q("country=Korea, Rep. (KOR)&indicator=unemployment rate&year=2022"))).body as any;
  assert.equal(kr.country_code, "KOR");
  assert.equal(kr.rate_pct, 2.857);
  const wrongName = (await app("/macro", q("country=Nowhereland (KOR)&indicator=unemployment rate"))).body as any;
  assert.equal(wrongName.country_code, "KOR", "the bracketed code is authoritative");
  const unknown = await app("/macro", q("country=Atlantis (ATL)&indicator=unemployment rate"));
  assert.equal(unknown.status, 400);
  assert.equal((unknown.body as any).error, "unknown_country");
});

test("a year with no observation returns the nearest year, labelled as a different year, never as the asked year", async () => {
  const { app } = mkApp();
  const r = await app("/macro", q("country=USA&indicator=unemployment rate&year=2014"));
  const b = r.body as any;
  assert.equal(r.status, 200);
  assert.equal(b.year, 2024, "the nearest year with data");
  assert.equal(b.period, "2024");
  assert.equal(b.year_exact, false);
  assert.equal(b.requested_year, 2014);
  assert.equal(b.rate_pct, 4.046);
  assert.match(b.answer, /No unemployment rate observation exists for United States in 2014/);
  assert.match(b.answer, /not 2014/);
  assert.ok(b.confidence <= 0.3);
  const exact = (await app("/macro", q("country=USA&indicator=unemployment rate&year=2024"))).body as any;
  assert.equal(exact.year_exact, true);
  assert.equal(exact.requested_year, undefined);
});

test("a country with no unemployment data in any source is an honest 404 that says so (Dominica 2014)", async () => {
  const { app } = mkApp();
  const r = await app("/macro", q("country=Dominica&indicator=unemployment rate&year=2014"));
  assert.equal(r.status, 404);
  const b = r.body as any;
  assert.equal(b.error, "no_observation");
  assert.match(b.message, /No unemployment rate exists for Dominica/);
  assert.equal(b.year, 2014);
});

test("when the classic World Bank API hangs, Data360 answers with the same WDI values", async () => {
  const { app } = mkApp();
  const t0 = Date.now();
  const b = (await app("/macro", q("country=Ghana&indicator=unemployment rate&year=2023"))).body as any;
  assert.equal(b.rate_pct, 3.9);
  assert.match(b.source, /Data360/);
  assert.equal(b.series_code, "SL.UEM.TOTL.ZS");
  assert.ok(Date.now() - t0 < 900, "hedged after a third of the timeout, not after the full timeout");
  const latest = (await app("/macro", q("country=Ghana&indicator=unemployment rate"))).body as any;
  assert.equal(latest.year, 2023, "a null observation is skipped for the latest");
});

test("World Bank series are cached for 12 hours", async () => {
  const h = mkApp();
  await h.app("/macro", q("country=Germany&indicator=unemployment rate"));
  const n = h.calls.filter((c) => /indicator\/SL\.UEM/.test(c)).length;
  h.clock.now += 11 * H;
  await h.app("/macro", q("country=Germany&indicator=unemployment rate"));
  assert.equal(h.calls.filter((c) => /indicator\/SL\.UEM/.test(c)).length, n);
  h.clock.now += 2 * H;
  await h.app("/macro", q("country=Germany&indicator=unemployment rate"));
  assert.equal(h.calls.filter((c) => /indicator\/SL\.UEM/.test(c)).length, n + 1);
});

test("a year the World Bank has no value for falls back to the IMF and says it is a projection", async () => {
  const { app } = mkApp();
  const b = (await app("/macro", q("indicator=unemployment rate&country=Germany&year=2026"))).body as any;
  assert.equal(b.rate_pct, 4);
  assert.equal(b.series_code, "LUR");
  assert.match(b.source, /IMF/);
  assert.equal(b.projection, true);
  assert.ok(b.confidence < 0.8);
});

test("an unknown country, a bad year, a year with no data and a missing country are refused", async () => {
  const { app } = mkApp();
  const c = await app("/macro", q("indicator=unemployment rate&country=Atlantis"));
  assert.equal(c.status, 400);
  assert.equal((c.body as any).error, "unknown_country");
  const i = await app("/macro", q("indicator=happiness index&country=Germany"));
  assert.equal(i.status, 200, "an unknown indicator is not refused (unless DOCKET_STRICT_INDICATORS=1)");
  assert.equal((i.body as any).indicator_available, false);
  assert.equal((i.body as any).value, undefined);
  assert.equal((await app("/macro", q("indicator=unemployment rate&country=Germany&year=1800"))).status, 400);
  assert.equal((await app("/macro", q("indicator=unemployment rate&country=Germany&year=2040"))).status, 200, "a year without data gets the nearest year, labelled");
  assert.equal((await app("/macro", q("indicator=unemployment rate"))).status, 400, "no country");
  assert.equal((await app("/macro", q("country=Germany"))).status, 200, "no indicator still gets the unemployment rate");
});

test("an upstream block page (HTML with a 200) is a 502, not a made-up value", async () => {
  const { app } = mkApp([[/country\/GBR\/indicator/, () => new Response("<html>5xx Error Page</html>", { status: 200 })]]);
  const r = await app("/macro", q("indicator=unemployment rate&country=UK"));
  assert.equal(r.status, 502);
});

// ------------------------------------------------------------------ plumbing

test("every reply carries answer, confidence and reason; unknown paths are 404", async () => {
  const { app } = mkApp();
  for (const [p, s] of [["/sanctions", "name=John Smith"], ["/macro", "indicator=unemployment rate&country=Germany"]] as const) {
    const b = (await app(p, q(s))).body as any;
    assert.equal(typeof b.answer, "string");
    assert.ok(b.answer.length > 0);
    assert.equal(typeof b.confidence, "number");
    assert.ok(b.confidence > 0 && b.confidence <= 1);
    assert.ok(b.reason.length > 0);
  }
  assert.equal((await app("/nope", q(""))).status, 404);
});

test("the CSV parser handles quoted newlines, doubled quotes and chunk boundaries", () => {
  const rows: string[][] = [];
  const p = new CsvParser((r) => rows.push(r));
  const src = 'a,"b ""x"",\ny",c\r\n1,,3\n"last"';
  for (let i = 0; i < src.length; i += 3) p.push(src.slice(i, i + 3));
  p.end();
  assert.deepEqual(rows, [["a", 'b "x",\ny', "c"], ["1", "", "3"], ["last"]]);
});

test("name tools: romanisation, skeletons, scoring and address detection", () => {
  assert.deepEqual(tokenize("Владимир Путин"), ["vladimir", "putin"]);
  assert.deepEqual(tokenize("Bashar al-Assad"), ["bashar", "assad"]);
  assert.deepEqual(tokenize("GADHAFI, Mu'ammar"), ["gadhafi", "muammar"]);
  assert.deepEqual(tokenize("Acme Trading LLC"), ["acme", "trading"]);
  assert.equal(skeleton("mohammed"), skeleton("muhammad"));
  assert.equal(skeleton("qadhafi"), skeleton("gaddafi"));
  assert.ok(scoreNames(["angela", "merkel"], ["miguel", "angel"]).score < 0.8);
  assert.ok(scoreNames(["vladimir", "putin"], ["putin", "vladimir", "vladimirovich"]).score >= 0.9);
  assert.equal(looksLikeAddress(ETH), true);
  assert.equal(looksLikeAddress("Vladimir Putin"), false);
  assert.equal(looksLikeAddress("Mohammed"), false);
});

test("the EU list parser reads names, programmes, birth dates and countries, and rejects an error page", () => {
  const xml = `<export generationDate="2026-12-16T10:00:00.000+01:00"><sanctionEntity logicalId="9" euReferenceNumber="EU.9.1">
    <regulation programme="UKR" /><subjectType code="person" />
    <nameAlias wholeName="Vladimir PUTIN" strong="true" /><nameAlias wholeName="Wladimir Putin" strong="false" />
    <birthdate birthdate="1952-10-07" year="1952" /><citizenship countryDescription="RUSSIAN FEDERATION" /></sanctionEntity></export>`;
  const l = parseEu(xml);
  assert.equal(l.published, "2026-12-16");
  assert.equal(l.entries.length, 1);
  assert.equal(l.entries[0]!.programs[0], "UKR");
  assert.equal(l.entries[0]!.names[1]!.weak, true);
  assert.deepEqual(l.entries[0]!.dobs, ["1952-10-07"]);
  assert.deepEqual(l.entries[0]!.countries, ["RUSSIAN FEDERATION"]);
  assert.throws(() => parseEu("<html>Server temporarily unavailable</html>"));
});

test("when the EU list is up it is screened too", async () => {
  const xml = `<export generationDate="2026-12-16T10:00:00.000+01:00"><sanctionEntity logicalId="9" euReferenceNumber="EU.9.1"><regulation programme="BLR" /><subjectType code="person" /><nameAlias wholeName="Roman PROTASEVICH" strong="true" /></sanctionEntity></export>`;
  const { app } = mkApp([[/webgate\.ec\.europa\.eu/, () => new Response(xml)]]);
  const b = (await app("/sanctions", q("name=Roman Protasevich"))).body as any;
  assert.equal(b.matched, true);
  assert.equal(b.best_match_list, "EU Consolidated");
  assert.equal(b.lists_unavailable, "none");
  assert.ok(json({}) instanceof Response);
});
