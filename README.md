# Docket

A Telegraph miner with two endpoints, each serving one intent. TypeScript on Node 22+, run with tsx, no API keys,
one runtime dependency (`tsx`).

| Endpoint | Intent | Scored field |
| --- | --- | --- |
| `GET /sanctions?name=` | `SANCTIONS_SCREENING_MATCH_GENERAL` | `matched` (bool) |
| `GET /macro?indicator=&country=&year=` | `MACRO_ECONOMIC_INDICATOR_GENERAL` | `rate_pct` (unemployment rate) |

Every reply carries `answer`, `confidence` and `reason` (`src/explain.ts`), which `docket.yaml` maps as the
`signal_mapping`. Field names follow the live schemas at `devnode.telegraphprotocol.com/engine/v1/intents/<ID>` as flat
scalars; the list-valued fields (`matches`, `lists`) are the schema's off-chain ones.

## Sanctions screening

Sources, all downloaded from their publishers and held in memory:

| List | Source |
| --- | --- |
| OFAC SDN | `sanctionslistservice.ofac.treas.gov` `SDN.CSV`, `ALT.CSV`, `ADD.CSV` (the Treasury service behind the treasury.gov downloads, which redirect to it) |
| OFAC Consolidated (non-SDN) | the same service, `CONS_PRIM.CSV`, `CONS_ALT.CSV`, `CONS_ADD.CSV` |
| UN Security Council | `scsanctions.un.org/resources/xml/en/consolidated.xml` |
| UK Sanctions List | `sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv`. OFSI's own `ConList.csv` is retired (HTTP 409); the FCDO list carries those designations |
| EU consolidated | the public FSF XML. **Best effort**: on 17 Dec 2026 the endpoint answered with a "Server temporarily unavailable" page, so the parser is tested on a fixture only and has not been run against the real file. While it is down the reply says so in `lists_unavailable` |

**OpenSanctions is not used.** Its bulk data is licensed CC BY-NC 4.0, so it is free for non-commercial use only and
needs attribution, and its default dataset is large for the memory budget. It mostly republishes the lists above. If it
is ever added it should be opt-in and the licence stated to callers.

**Start-up.** Each list is usable as soon as it is in (OFAC SDN first, the slow 50 MB UK file last). A request in the
first 15 seconds waits for the lists still loading; after that, or if only OFAC SDN is in, it answers from what is loaded
and names the rest in `lists_unavailable`. A request with no OFAC SDN at all waits for that one list. A download that
fails is retried once at once, and a list that has never loaded is retried every 20 seconds.

**Freshness.** Lists load at start and a list is reloaded once it is 6 hours old (`DOCKET_REFRESH_HOURS`), checked on
each request and hourly by a timer. A list that fails to reload keeps its previous data and is retried after 5 minutes.
A list older than 24 hours is dropped from screening and named in `lists_unavailable`. If the OFAC SDN list is that old,
every screening is refused with `503 lists_stale` rather than answered from stale data. The reply's `lists` names each
list checked with its publication date.

**Matching** (`src/names.ts`, `src/store.ts`):
- Names and aliases are lower-cased, accents removed, Cyrillic and Arabic script romanised, apostrophes dropped,
  particles (`al`, `bin`, `ibn`...) and legal forms (`LLC`, `PJSC`...) ignored.
- Words are compared with Jaro-Winkler (at least 0.92), or by a shared consonant skeleton when the spellings are also
  close, which covers Qadhafi/Kadhafi/Gaddafi and Mohammed/Muhammad.
- Every query word must find a counterpart. A name may carry extra words (patronymic, second surname) at a 5% penalty
  for one and 15% for two or more, so "Maria Garcia" against "GAXIOLA GARCIA, Maria Elena" is a possible match, not a
  match. A single word only matches a single-word listing.
- `matched` is true at a score of 0.9 or more on a name or a non-weak alias. Between 0.8 and 0.9, on a weak alias, or
  when a supplied `dob` (year, within one) contradicts the entry, it is reported in `possible_matches` instead.
- Optional `dob` and `country` params corroborate (`dob_match`, `dob_conflict`, `country_match`).
- Wallets: if `name` (or `address`) looks like a crypto address it is checked by exact match against the
  "Digital Currency Address" fields of the OFAC lists (EVM addresses case-insensitively, others case-sensitively).
  No other list publishes addresses, so a clean result is weaker (confidence 0.8) than a name result.

Reply fields: `name`, `query_type`, `matched`, `match_score`, `match_count`, `matches[]` (list, id, listed and matched
name, type, programmes, score, date of birth, country), `possible_matches[]`, `lists[]`, `lists_unavailable`, and flat
`best_match`, `best_match_list`, `programme`, `date_of_birth`, `country`.

**Memory.** Lists are parsed one at a time and the 50 MB UK CSV is stream-parsed, never held as one string. Measured
with all four reachable lists (about 27,000 entries): peak RSS about 300 MB, 160 to 280 MB at rest. `npm start` also
caps the V8 heap at 320 MB, and the loader was run with a 256 MB cap to confirm it fits.

## Macro indicators

The intent scores only `rate_pct`, which its schema defines as the unemployment rate. So `rate_pct` is **always**
World Bank `SL.UEM.TOTL.ZS` (ILO modelled) for the country and year, or the latest available year when none is given
(`year` says which), whatever `indicator` says (see below for how it is labelled). Fallbacks: ILOSTAT (`UNE_2EAP_SEX_AGE_RT_A`, the same ILO modelled series,
keyless), then the IMF DataMapper (`LUR`). Both publish projections, so with no year they stop at the last completed
year. A bundled snapshot of the World Bank country list (`src/countries.json`) keeps country lookup working during a
World Bank outage.

**What the other fields describe.** `indicator`, `indicator_name`, `value`, `year`, `unit`, `series_code`, `source` and
the `answer` always describe the series that was asked for, and only that series. Asking for `GDP` for Nigeria 2023
returns `NY.GDP.MKTP.CD` and its value, never an unemployment figure under another name. `rate_pct` is still the
unemployment rate, and when another indicator was asked it is labelled `rate_pct_indicator`, `rate_pct_series`,
`rate_pct_year`, `rate_pct_source` and `rate_pct_year_exact`, and the `answer` says it is not the series asked for.
Matching of the indicator name is exact (a table of aliases, a World Bank code also works); there is no fuzzy fallback.

Served: unemployment rate, inflation (`FP.CPI.TOTL.ZG`), consumer price index (`cpi`, `FP.CPI.TOTL`), gdp growth,
gdp, gdp per capita, population, government debt, current account balance, exports (current US$, and `exports % of gdp`),
real interest rate, lending interest rate, deposit interest rate. A bare `interest rate` is ambiguous (policy,
lending, deposit and real rates are different series) and is not mapped. A name that is not served (`T10Y2Y`,
`happiness index`, `interest rate`) is a 200 with `indicator_available: false`, no `value`, no `series_code`, an
`indicator_note` listing what is served, and `rate_pct` labelled as above. Set `DOCKET_STRICT_INDICATORS=1` to make it a
400 `unknown_indicator` instead. A served indicator with no value for that country and year is also
`indicator_available: false`; the nearest year of a different series is never substituted.

**Time limits.** Every macro request has a 12 s overall deadline (504 `upstream_timeout`). The requested indicator is
fetched in parallel with the unemployment rate and cut off after 8 s (reported unavailable, the rest of the reply still
arrives). World Bank attempts are 8 s, ILOSTAT, the IMF and the country list 6 s, one attempt each.

Country by name, ISO2 or ISO3 (World Bank names, plus aliases such as "USA", "UK", "South Korea", "Türkiye").

Country names may carry a World Bank style code in brackets (`United Kingdom (GBR)`, `Korea, Rep. (KOR)`): the code wins,
else the name is used.

A year with no observation: if the country has data for other years, the reply is 200 with the nearest year (the earlier
one on a tie), `year_exact: false`, `requested_year`, a `year_note`, an answer that says "not <year>", and confidence 0.3.
If the country has no unemployment data in any source at all (Dominica), it is a 404 `no_observation` that says so.
Nothing is ever reported under a year it does not belong to.

Reliability: the classic World Bank API sometimes returns a block page and, for small countries such as Dominica, hangs.
Each request starts it, and if it has not answered within a third of the timeout, or has failed, asks World Bank
Data360 (same WDI values, checked equal for Germany 2022 and 2025) and takes whichever answers first; ILOSTAT and the IMF
follow. Series are cached for 12 hours. No macro data is prefetched.

Refusals: unknown country 400 `unknown_country`, year outside 1960 to 2100 400 `bad_year`, no unemployment value in
either source 404 `no_observation`, an upstream outage or block page 502 (never reported as "no data").

Two upstream facts found while building it: the World Bank firewall returns an HTML block page for some clients when a
`date=` parameter is sent, so Docket fetches the whole (small) series and picks the year itself; and the IMF
DataMapper ignores its country path segment and returns every country, so it is cached per indicator. OECD was not used:
its SDMX endpoints need an exact dataflow and key per dataset, and the World Bank and IMF cover the same ground.

## Run and test

```powershell
npm ci
npm test            # 32 offline tests with a fake fetch
npm run typecheck
$env:PORT = 8100; npm start
```

`DOCKET_PRELOAD=0` (skip loading the sanctions lists at startup; the first screening then waits for them), `DOCKET_REFRESH_HOURS` (default 6), `DOCKET_LIMIT_PER_MINUTE` (default 240 per IP), `PORT`, `HOST`. The first load takes
about 100 seconds (the UK file is slow); until the OFAC SDN list is in, `/sanctions` waits for it, then answers.
`/health` and `/docket.yaml` are served directly. Behind Caddy it lives at `https://docket-hub.up.railway.app`.

`docket.yaml` has no `id` yet; that is assigned when the miner is registered.
