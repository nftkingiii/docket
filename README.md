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
(`year` says which), whatever `indicator` says. Fallbacks: ILOSTAT (`UNE_2EAP_SEX_AGE_RT_A`, the same ILO modelled series,
keyless), then the IMF DataMapper (`LUR`). Both publish projections, so with no year they stop at the last completed
year. A bundled snapshot of the World Bank country list (`src/countries.json`) keeps country lookup working during a
World Bank outage.

Another indicator (`inflation`, `gdp growth`, `gdp`, `gdp per capita`, `population`, `government debt`, `current account
balance`) is returned beside it in `requested_indicator`, `requested_value`, `requested_series`, `requested_year` and
`requested_unit`, and `answer` says so. A name this miner does not serve (for example `T10Y2Y`) sets
`requested_available: false`; it is never refused.

Country by name, ISO2 or ISO3 (World Bank names, plus aliases such as "USA", "UK", "South Korea", "Türkiye").

Reliability: World Bank calls have a 20 s timeout and one retry, and series are cached for 12 hours. No macro data is
prefetched.

Refusals: unknown country 400 `unknown_country`, year outside 1960 to 2100 400 `bad_year`, no unemployment value in
either source 404 `no_observation`, an upstream outage or block page 502 (never reported as "no data").

Two upstream facts found while building it: the World Bank firewall returns an HTML block page for some clients when a
`date=` parameter is sent, so Docket fetches the whole (small) series and picks the year itself; and the IMF
DataMapper ignores its country path segment and returns every country, so it is cached per indicator. OECD was not used:
its SDMX endpoints need an exact dataflow and key per dataset, and the World Bank and IMF cover the same ground.

## Run and test

```powershell
npm ci
npm test            # 22 offline tests with a fake fetch
npm run typecheck
$env:PORT = 8100; npm start
```

`DOCKET_PRELOAD=0` (skip loading the sanctions lists at startup; the first screening then waits for them), `DOCKET_REFRESH_HOURS` (default 6), `DOCKET_LIMIT_PER_MINUTE` (default 240 per IP), `PORT`, `HOST`. The first load takes
about 100 seconds (the UK file is slow); until the OFAC SDN list is in, `/sanctions` waits for it, then answers.
`/health` and `/docket.yaml` are served directly. Behind Caddy it lives at `https://34-9-78-236.sslip.io/docket`.

`docket.yaml` has no `id` yet; that is assigned when the miner is registered.
