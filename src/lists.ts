/** Loaders for the official sanctions lists. Each one returns plain entries; matching lives in store.ts. */
import { type Ctx, getList } from "./core.ts";
import { parseCsvResponse } from "./csv.ts";

export type EntryType = "individual" | "entity" | "vessel" | "aircraft";

export interface ListedName {
  name: string;
  /** weak aliases can only ever be "possible" matches */
  weak: boolean;
}

export interface Entry {
  list: string;
  id: string;
  name: string;
  type: EntryType;
  programs: string[];
  names: ListedName[];
  dobs: string[];
  countries: string[];
  wallets: { ccy: string; addr: string }[];
}

export interface Loaded {
  entries: Entry[];
  /** publication date of the list, as the publisher states it */
  published: string;
}

export interface SourceDef {
  id: string;
  label: string;
  /** the screening cannot be answered without this list */
  critical: boolean;
  urls: string[];
  load: (ctx: Ctx) => Promise<Loaded>;
}

const OFAC = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
const nul = (s: string | undefined): string => {
  const t = (s ?? "").trim();
  return t === "-0-" ? "" : t;
};

// ---------------------------------------------------------------- OFAC

const WALLET_RE = /Digital Currency Address - ([A-Z0-9]+) ([A-Za-z0-9]+)/g;

function ofacType(t: string): EntryType {
  const s = t.toLowerCase();
  return s === "individual" ? "individual" : s === "vessel" ? "vessel" : s === "aircraft" ? "aircraft" : "entity";
}

function parseRemarks(e: Entry, remarks: string): void {
  for (const m of remarks.matchAll(/(?:^|;\s*)(?:alt\.\s*)?DOB ([^;]+)/g)) e.dobs.push(m[1]!.trim());
  for (const m of remarks.matchAll(/(?:^|;\s*)(?:alt\.\s*)?nationality ([^;]+)/gi)) e.countries.push(m[1]!.trim());
  for (const m of remarks.matchAll(/(?:^|;\s*)(?:alt\.\s*)?citizen ([^;]+)/gi)) e.countries.push(m[1]!.trim());
  for (const m of remarks.matchAll(WALLET_RE)) e.wallets.push({ ccy: m[1]!, addr: m[2]! });
}

async function loadOfacPair(ctx: Ctx, list: string, prim: string, alt: string, add: string): Promise<Loaded> {
  const byId = new Map<string, Entry>();
  await parseCsvResponse(await getList(ctx, `${OFAC}/${prim}`), (r) => {
    const id = nul(r[0]);
    const name = nul(r[1]);
    if (!id || !name || !/^\d+$/.test(id)) return;
    const e: Entry = {
      list,
      id,
      name,
      type: ofacType(nul(r[2])),
      programs: nul(r[3]).split("] [").map((p) => p.trim()).filter(Boolean),
      names: [{ name, weak: false }],
      dobs: [],
      countries: [],
      wallets: [],
    };
    parseRemarks(e, nul(r[11]) || nul(r[r.length - 1]));
    byId.set(id, e);
  });
  await parseCsvResponse(await getList(ctx, `${OFAC}/${alt}`), (r) => {
    const e = byId.get(nul(r[0]));
    const name = nul(r[3]);
    if (e && name) e.names.push({ name, weak: false });
  });
  await parseCsvResponse(await getList(ctx, `${OFAC}/${add}`), (r) => {
    const e = byId.get(nul(r[0]));
    const c = nul(r[4]);
    if (e && c && !e.countries.includes(c)) e.countries.push(c);
  });
  return { entries: [...byId.values()], published: "" };
}

/** OFAC states no publication date inside the CSVs, so the Last-Modified header is used. */
async function withDate(ctx: Ctx, file: string, loaded: Loaded): Promise<Loaded> {
  try {
    const r = await ctx.fetch(`${OFAC}/${file}`, { method: "HEAD", signal: AbortSignal.timeout(ctx.timeoutMs) });
    const lm = r.headers.get("last-modified");
    if (lm) loaded.published = new Date(lm).toISOString().slice(0, 10);
  } catch {
    /* keep empty */
  }
  if (!loaded.published) loaded.published = new Date(ctx.now()).toISOString().slice(0, 10);
  return loaded;
}

export const ofacSdn: SourceDef = {
  id: "ofac_sdn",
  label: "OFAC SDN",
  critical: true,
  urls: [`${OFAC}/SDN.CSV`, `${OFAC}/ALT.CSV`, `${OFAC}/ADD.CSV`],
  load: async (ctx) => withDate(ctx, "SDN.CSV", await loadOfacPair(ctx, "OFAC SDN", "SDN.CSV", "ALT.CSV", "ADD.CSV")),
};

export const ofacCons: SourceDef = {
  id: "ofac_consolidated",
  label: "OFAC Consolidated (non-SDN)",
  critical: false,
  urls: [`${OFAC}/CONS_PRIM.CSV`, `${OFAC}/CONS_ALT.CSV`, `${OFAC}/CONS_ADD.CSV`],
  load: async (ctx) => withDate(ctx, "CONS_PRIM.CSV", await loadOfacPair(ctx, "OFAC Consolidated", "CONS_PRIM.CSV", "CONS_ALT.CSV", "CONS_ADD.CSV")),
};

// ---------------------------------------------------------------- XML helpers

const unxml = (s: string): string =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const tag = (block: string, name: string): string => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return m ? unxml(m[1]!.trim()) : "";
};
const tags = (block: string, name: string): string[] =>
  [...block.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => unxml(m[1]!.trim())).filter(Boolean);
const blocks = (xml: string, name: string): string[] =>
  [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]!);
const attr = (s: string, name: string): string => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(s);
  return m ? unxml(m[1]!) : "";
};

// ---------------------------------------------------------------- UN

const UN_URL = "https://scsanctions.un.org/resources/xml/en/consolidated.xml";

export function parseUn(xml: string): Loaded {
  const entries: Entry[] = [];
  const published = (/dateGenerated="([^"]+)"/.exec(xml)?.[1] ?? "").slice(0, 10);
  for (const [kind, type] of [["INDIVIDUAL", "individual"], ["ENTITY", "entity"]] as const) {
    for (const b of blocks(xml, kind)) {
      const id = tag(b, "REFERENCE_NUMBER") || tag(b, "DATAID");
      const name = ["FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME"].map((t) => tag(b, t)).filter(Boolean).join(" ");
      if (!id || !name) continue;
      const e: Entry = { list: "UN Security Council", id, name, type, programs: [], names: [{ name, weak: false }], dobs: [], countries: [], wallets: [] };
      const prog = tag(b, "UN_LIST_TYPE");
      if (prog) e.programs.push(prog);
      for (const a of blocks(b, `${kind}_ALIAS`)) {
        const an = tag(a, "ALIAS_NAME");
        if (an) e.names.push({ name: an, weak: tag(a, "QUALITY").toLowerCase() !== "good" });
      }
      for (const d of blocks(b, `${kind}_DATE_OF_BIRTH`)) {
        const v = tag(d, "DATE") || tag(d, "YEAR") || tag(d, "FROM_YEAR");
        if (v) e.dobs.push(v);
      }
      for (const n of blocks(b, "NATIONALITY")) {
        const v = tag(n, "VALUE");
        if (v) e.countries.push(v);
      }
      for (const a of blocks(b, `${kind}_ADDRESS`)) {
        const v = tag(a, "COUNTRY");
        if (v && !e.countries.includes(v)) e.countries.push(v);
      }
      entries.push(e);
    }
  }
  return { entries, published };
}

export const unList: SourceDef = {
  id: "un_sc",
  label: "UN Security Council",
  critical: false,
  urls: [UN_URL],
  load: async (ctx) => parseUn(await (await getList(ctx, UN_URL)).text()),
};

// ---------------------------------------------------------------- UK (FCDO UK Sanctions List, which carries the OFSI designations)

const UK_URL = "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv";

export async function loadUk(res: Response): Promise<Loaded> {
  const byId = new Map<string, Entry>();
  let published = "";
  let col: Record<string, number> | null = null;
  await parseCsvResponse(res, (r) => {
    if (!col) {
      const rd = /^Report Date:\s*(.+)$/.exec(r[0] ?? "");
      if (rd) {
        published = rd[1]!.trim();
        return;
      }
      if (r.includes("Unique ID")) {
        col = {};
        r.forEach((h, i) => (col![h.trim()] = i));
      }
      return;
    }
    const g = (h: string): string => {
      const i = col![h];
      return i === undefined ? "" : (r[i] ?? "").trim();
    };
    const id = g("Unique ID");
    if (!id) return;
    const parts = ["Name 1", "Name 2", "Name 3", "Name 4", "Name 5", "Name 6"].map(g).filter(Boolean);
    const name = parts.join(" ");
    const nonLatin = g("Name non-latin script");
    const kind = g("Designation Type").toLowerCase();
    let e = byId.get(id);
    if (!e) {
      e = {
        list: "UK Sanctions List",
        id,
        name,
        type: kind === "individual" ? "individual" : kind === "ship" ? "vessel" : "entity",
        programs: [],
        names: [],
        dobs: [],
        countries: [],
        wallets: [],
      };
      byId.set(id, e);
    }
    const regime = g("Regime Name");
    if (regime && !e.programs.includes(regime)) e.programs.push(regime);
    const weak = g("Alias strength").toLowerCase() === "weak";
    const primary = g("Name type").toLowerCase().startsWith("primary name") && !g("Name type").toLowerCase().includes("variation");
    if (name) {
      if (primary || !e.name) e.name = name;
      e.names.push({ name, weak: !primary && weak });
    }
    if (nonLatin) e.names.push({ name: nonLatin, weak });
    for (const [h, arr] of [["D.O.B", e.dobs], ["Nationality(/ies)", e.countries], ["Address Country", e.countries], ["Country of birth", e.countries]] as const) {
      const v = g(h);
      if (v && !arr.includes(v)) arr.push(v);
    }
  });
  return { entries: [...byId.values()].filter((e) => e.name), published };
}

export const ukList: SourceDef = {
  id: "uk_sanctions",
  label: "UK Sanctions List",
  critical: false,
  urls: [UK_URL],
  load: async (ctx) => loadUk(await getList(ctx, UK_URL)),
};

// ---------------------------------------------------------------- EU (best effort: the public endpoint is often down)

const EU_URL = "https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw";

export function parseEu(xml: string): Loaded {
  if (!/<export\b/.test(xml)) throw new Error("not_eu_xml");
  const entries: Entry[] = [];
  const published = (/generationDate="([^"]+)"/.exec(xml)?.[1] ?? "").slice(0, 10);
  for (const m of xml.matchAll(/<sanctionEntity\b([^>]*)>([\s\S]*?)<\/sanctionEntity>/g)) {
    const head = m[1]!;
    const b = m[2]!;
    const id = attr(head, "euReferenceNumber") || attr(head, "logicalId");
    const aliases = [...b.matchAll(/<nameAlias\b([^>]*?)\/?>/g)].map((a) => ({ name: attr(a[1]!, "wholeName"), strong: attr(a[1]!, "strong") !== "false" })).filter((a) => a.name);
    if (!id || !aliases.length) continue;
    const subject = /<subjectType\b[^>]*\bcode="([^"]*)"/.exec(b)?.[1] ?? "";
    const e: Entry = {
      list: "EU Consolidated",
      id,
      name: aliases[0]!.name,
      type: subject === "person" ? "individual" : "entity",
      programs: [...new Set([...b.matchAll(/<regulation\b([^>]*?)\/?>/g)].map((r) => attr(r[1]!, "programme")).filter(Boolean))],
      names: aliases.map((a, i) => ({ name: a.name, weak: i > 0 && !a.strong })),
      dobs: [...b.matchAll(/<birth[dD]ate\b([^>]*?)\/?>/g)].map((d) => attr(d[1]!, "birthdate") || attr(d[1]!, "year")).filter(Boolean),
      countries: [...new Set([...b.matchAll(/<(?:citizenship|address)\b([^>]*?)\/?>/g)].map((c) => attr(c[1]!, "countryDescription")).filter(Boolean))],
      wallets: [],
    };
    entries.push(e);
  }
  return { entries, published };
}

export const euList: SourceDef = {
  id: "eu_consolidated",
  label: "EU Consolidated",
  critical: false,
  urls: [EU_URL],
  load: async (ctx) => parseEu(await (await getList(ctx, EU_URL)).text()),
};

// the slow 50 MB UK file goes last so every other list is usable early
export const ALL_SOURCES: SourceDef[] = [ofacSdn, unList, ofacCons, euList, ukList];
