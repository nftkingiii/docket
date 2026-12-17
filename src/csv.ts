/** Incremental CSV parser (RFC 4180 quoting, quoted newlines). Feed it chunks; it emits whole rows. */
export class CsvParser {
  private row: string[] = [];
  private field = "";
  private inQuotes = false;
  private pendingQuote = false; // saw a quote inside a quoted field; may be an escaped quote
  private sawAny = false;

  constructor(private onRow: (row: string[]) => void) {}

  push(chunk: string): void {
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (this.pendingQuote) {
        this.pendingQuote = false;
        if (c === 34) {
          this.field += '"';
          continue;
        }
        this.inQuotes = false; // the quote closed the field; fall through to handle c
      }
      if (this.inQuotes) {
        if (c === 34) this.pendingQuote = true;
        else this.field += chunk[i];
        continue;
      }
      if (c === 34 && this.field === "") {
        this.inQuotes = true;
        this.sawAny = true;
      } else if (c === 44) {
        this.row.push(this.field);
        this.field = "";
        this.sawAny = true;
      } else if (c === 10 || c === 13) {
        if (c === 13 && chunk.charCodeAt(i + 1) === 10) i++;
        this.endRow();
      } else {
        this.field += chunk[i];
        this.sawAny = true;
      }
    }
  }

  end(): void {
    if (this.pendingQuote) {
      this.pendingQuote = false;
      this.inQuotes = false;
    }
    if (this.sawAny || this.field !== "" || this.row.length) this.endRow();
  }

  private endRow(): void {
    if (this.sawAny || this.field !== "" || this.row.length) {
      this.row.push(this.field);
      this.onRow(this.row);
    }
    this.row = [];
    this.field = "";
    this.sawAny = false;
  }
}

/** Stream a Response body through the parser so a 50 MB list never sits in memory as one string. */
export async function parseCsvResponse(res: Response, onRow: (row: string[]) => void): Promise<void> {
  const parser = new CsvParser(onRow);
  if (!res.body) {
    parser.push(await res.text());
    parser.end();
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let first = true;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let text = decoder.decode(value, { stream: true });
    if (first) {
      text = text.replace(/^﻿/, "");
      first = false;
    }
    parser.push(text);
  }
  parser.push(decoder.decode());
  parser.end();
}
