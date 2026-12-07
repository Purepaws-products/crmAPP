// Bank statement parsers: CSV/TXT exports and PDF statements. One parser per bank where the layout is known
// (HDFC first), plus a generic fallback that finds the header row by keywords (works for most SBI, ICICI,
// Axis and Federal exports). Pure functions: no database, no files.

export interface ParsedLine {
  date: string; // YYYY-MM-DD
  value_date: string | null;
  description: string;
  ref: string | null;
  debit: number; // paise
  credit: number; // paise
  balance: number | null; // paise, after this line
}

export interface ParseResult {
  parser: string;
  lines: ParsedLine[];
  /** Lines whose balance doesn't follow from the previous one: a sign of a misread row. */
  balance_breaks: number;
  warnings: string[];
}

// ---------- primitives ----------

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Indian statement dates: 05/11/26, 05/11/2026, 05-11-2026, 05-Nov-2026, 05 Nov 2026, 2026-11-05. Day first. */
export function parseDate(s: string | undefined | null): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  let d: number, mo: number, y: number;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else {
    m = t.match(/^(\d{1,2})[\s/-]([A-Za-z]{3})[A-Za-z]*[\s/,-]+(\d{2,4})$/);
    if (!m || !MONTHS[m[2].toLowerCase()]) return null;
    [d, mo, y] = [Number(m[1]), MONTHS[m[2].toLowerCase()], Number(m[3])];
  }
  if (y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "1,23,456.70", "₹ 500", "500.00 Cr", "(250.00)", "-250" → signed paise. Empty → 0. Not a number → null. */
export function parseAmount(s: string | undefined | null): number | null {
  if (s == null) return 0;
  let t = s.replace(/[₹,\s]|INR|Rs\.?/gi, '');
  if (!t || t === '-') return 0;
  let sign = 1;
  if (/dr$/i.test(t)) (sign = -1), (t = t.slice(0, -2));
  else if (/cr$/i.test(t)) t = t.slice(0, -2);
  if (/^\(.*\)$/.test(t)) (sign = -sign), (t = t.slice(1, -1));
  if (!/^-?\d+(\.\d{1,2})?$/.test(t)) return null;
  return sign * Math.round(Number(t) * 100);
}

/** RFC-4180-ish CSV reader; also handles tab- or pipe-delimited text and HDFC's padded "delimited" export. */
export function readDelimited(text: string): string[][] {
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const delim = [',', '\t', '|', ';'].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) row.push(cell.trim()), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some((x) => x)) rows.push(row);
      (row = []), (cell = '');
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some((x) => x)) rows.push(row);
  return rows;
}

function countBreaks(lines: ParsedLine[]) {
  let breaks = 0;
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1].balance;
    const b = lines[i].balance;
    if (a != null && b != null && a + lines[i].credit - lines[i].debit !== b) breaks++;
  }
  return breaks;
}

/** Statements are sometimes newest-first; put them oldest-first so balances chain. */
function oldestFirst(lines: ParsedLine[]) {
  if (lines.length > 1 && lines[0].date > lines[lines.length - 1].date) lines.reverse();
  return lines;
}

// ---------- tabular (CSV/TXT) ----------

type Col = 'date' | 'value_date' | 'desc' | 'ref' | 'debit' | 'credit' | 'amount' | 'drcr' | 'balance';
const HEADER_TESTS: [Col, RegExp][] = [
  ['value_date', /^value\s*(dt|dat|date)/],
  ['date', /^(txn|tran|transaction|posting)?\s*\.?\s*(date|dt)$|^date$/],
  ['desc', /narration|description|particulars|remarks|details/],
  ['drcr', /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type)$/],
  ['ref', /ref|cheque|chq|instrument/],
  ['debit', /withdrawal|debit|^dr\b|paid out/],
  ['credit', /deposit|credit|^cr\b|paid in/],
  ['balance', /balance/],
  ['amount', /^(txn\s*|transaction\s*)?amount/],
];

function mapHeader(row: string[]): Partial<Record<Col, number>> | null {
  const map: Partial<Record<Col, number>> = {};
  row.forEach((raw, i) => {
    const h = raw.toLowerCase().replace(/[()₹.]/g, ' ').replace(/\s+/g, ' ').trim();
    // Balance first so "Closing Balance" isn't read as a credit column, etc.
    const hit = h.includes('balance') ? 'balance' : HEADER_TESTS.find(([, re]) => re.test(h))?.[0];
    if (hit && map[hit] == null) map[hit] = i;
  });
  const hasMoney = (map.debit != null && map.credit != null) || map.amount != null;
  return map.date != null && map.desc != null && hasMoney ? map : null;
}

function parseTable(rows: string[][], parser: string): ParseResult | null {
  const h = rows.findIndex((r) => mapHeader(r));
  if (h < 0) return null;
  const map = mapHeader(rows[h])!;
  const lines: ParsedLine[] = [];
  const warnings: string[] = [];
  for (const r of rows.slice(h + 1)) {
    const date = parseDate(r[map.date!]);
    if (!date) continue; // footer, separator rows like "*****", page headers
    let debit = 0;
    let credit = 0;
    if (map.debit != null && map.credit != null) {
      debit = Math.abs(parseAmount(r[map.debit]) ?? 0);
      credit = Math.abs(parseAmount(r[map.credit]) ?? 0);
    } else {
      const a = parseAmount(r[map.amount!]) ?? 0;
      const t = map.drcr != null ? (r[map.drcr] ?? '').toLowerCase() : '';
      if (t.startsWith('d')) debit = Math.abs(a);
      else if (t.startsWith('c')) credit = Math.abs(a);
      else if (a < 0) debit = -a;
      else credit = a;
    }
    if (!debit && !credit) continue;
    const bal = map.balance != null ? parseAmount(r[map.balance]) : null;
    lines.push({
      date,
      value_date: map.value_date != null ? parseDate(r[map.value_date]) : null,
      description: (r[map.desc!] ?? '').replace(/\s+/g, ' ').trim(),
      ref: map.ref != null ? (r[map.ref] || '').replace(/^0+$/, '') || null : null,
      debit,
      credit,
      balance: bal,
    });
  }
  if (!lines.length) warnings.push('Found the header row but no transactions under it');
  oldestFirst(lines);
  return { parser, lines, balance_breaks: countBreaks(lines), warnings };
}

// ---------- text (PDF) ----------

const AMT = /^-?[\d,]+\.\d{2}(\s*(Cr|Dr))?$/i;
const DATE_START = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4})\b/;

/**
 * Text statements: a transaction line starts with a date and ends with amounts; the last amount is the
 * running balance. Lines without a leading date continue the previous narration. Debit vs credit comes
 * from how the balance moved, which works whatever the column order.
 */
export function parseTextStatement(lines: string[], parser: string, opening: number | null = null): ParseResult {
  const out: ParsedLine[] = [];
  const warnings: string[] = [];
  let prevBal = opening;
  let last: ParsedLine | null = null;
  // Summary blocks, page footers and the next page's header: none of it belongs to a narration.
  const stop = /^(statement summary|opening balance|\*|page \d|page no|generated on|end of statement|[a-z ]*bank limited\b|state account branch|registered office|account branch|statement of account|closing balance includes)/i;
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const dm = line.match(DATE_START);
    if (!dm) {
      if (stop.test(line)) last = null; // summary or page footer: nothing below continues the narration
      else if (last && !/^(date|txn date)/i.test(line) && !/^[\d,.\s]+$/.test(line) && line.length < 120) last.description += ` ${line}`;
      continue;
    }
    const date = parseDate(dm[1]);
    if (!date) continue;
    const tokens = line.slice(dm[0].length).trim().split(' ');
    // Pull trailing amounts (balance last), skipping a trailing value date.
    const amounts: number[] = [];
    let valueDate: string | null = null;
    while (tokens.length) {
      const t = tokens[tokens.length - 1];
      const next = tokens.length > 1 ? `${tokens[tokens.length - 2]} ${t}` : '';
      if (/^(Cr|Dr)$/i.test(t) && next && AMT.test(next.replace(' ', ''))) {
        amounts.unshift(parseAmount(next.replace(' ', ''))!);
        tokens.splice(-2);
      } else if (AMT.test(t)) {
        amounts.unshift(parseAmount(t)!);
        tokens.pop();
      } else break;
    }
    if (amounts.length < 2) continue; // not a transaction row (e.g. a heading that starts with a date)
    const vd = tokens.length ? parseDate(tokens[tokens.length - 1]) : null;
    if (vd) (valueDate = vd), tokens.pop();
    let ref: string | null = null;
    const r = tokens[tokens.length - 1];
    if (tokens.length > 1 && r && /^[A-Z0-9]{10,22}$/.test(r) && /\d{6}/.test(r)) (ref = r), tokens.pop();
    const balance = amounts[amounts.length - 1];
    const amount = Math.abs(amounts[amounts.length - 2]);
    let debit = 0;
    let credit = 0;
    if (prevBal != null && Math.abs(balance - prevBal) === amount) {
      if (balance < prevBal) debit = amount;
      else credit = amount;
    } else if (amounts.length >= 3) {
      // withdrawal and deposit columns both printed (one is 0.00)
      const [w, d] = amounts.slice(-3, -1).map(Math.abs);
      debit = w;
      credit = d;
    } else {
      debit = amount; // can't tell; flagged by the balance check below
      warnings.push(`Couldn't tell debit from credit on ${date}; assumed debit`);
    }
    last = { date, value_date: valueDate, description: tokens.join(' '), ref, debit, credit, balance };
    out.push(last);
    prevBal = balance;
  }
  return { parser, lines: oldestFirst(out), balance_breaks: countBreaks(out), warnings: warnings.slice(0, 20) };
}

/** Opening balance from a statement summary ("Opening Balance ... " then a row of numbers). */
function findOpening(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    if (!/opening balance/i.test(lines[i])) continue;
    for (const l of [lines[i], lines[i + 1] ?? '']) {
      const m = l.replace(/opening balance\s*:?/i, '').trim().match(/^-?[\d,]+\.\d{2}/);
      if (m) return parseAmount(m[0]);
    }
  }
  return null;
}

// ---------- bank-specific ----------

export interface Parser {
  id: string;
  bank: string;
  csv?: (rows: string[][]) => ParseResult | null;
  text?: (lines: string[]) => ParseResult | null;
}

const isHdfc = (s: string) => /hdfc/i.test(s);

export const PARSERS: Parser[] = [
  {
    id: 'hdfc',
    bank: 'HDFC Bank',
    // Net banking "Delimited"/CSV: Date, Narration, Value Dat, Debit Amount, Credit Amount, Chq/Ref Number, Closing Balance
    // XLS saved as CSV: Date, Narration, Chq./Ref.No., Value Dt, Withdrawal Amt., Deposit Amt., Closing Balance
    csv: (rows) => {
      const h = rows.find((r) => mapHeader(r));
      if (!h || !h.some((c) => /narration/i.test(c)) || !h.some((c) => /closing balance/i.test(c))) return null;
      return parseTable(rows, 'hdfc');
    },
    text: (lines) => {
      const head = lines.slice(0, 80).join(' ');
      if (!isHdfc(head) && !/Withdrawal Amt\.?\s+Deposit Amt\.?\s+Closing Balance/i.test(head)) return null;
      return parseTextStatement(lines, 'hdfc', findOpening(lines));
    },
  },
  {
    id: 'generic',
    bank: 'Other bank',
    csv: (rows) => parseTable(rows, 'generic'),
    text: (lines) => parseTextStatement(lines, 'generic', findOpening(lines)),
  },
];

/** Picks the first parser that recognises the file. `preferred` (e.g. the bank account's bank) is tried first. */
export function parseStatementText(content: string, kind: 'csv' | 'pdf', preferred?: string): ParseResult {
  const order = [...PARSERS].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
  const input = kind === 'csv' ? readDelimited(content) : content.split('\n');
  for (const p of order) {
    const res = kind === 'csv' ? p.csv?.(input as string[][]) : p.text?.(input as string[]);
    if (res && res.lines.length) return res;
  }
  return { parser: 'none', lines: [], balance_breaks: 0, warnings: ["Couldn't find any transactions. Try the bank's CSV download, or check the file is a statement."] };
}

/** Rebuilds text lines from a PDF by grouping text items on the same baseline. */
export async function pdfToLines(buf: Buffer, password?: string): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let doc;
  let task;
  try {
    task = pdfjs.getDocument({ data: new Uint8Array(buf), password, useSystemFonts: false, verbosity: 0 });
    doc = await task.promise;
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'PasswordException') throw Object.assign(new Error(password ? 'Wrong PDF password' : 'This PDF is password-protected. Enter its password (for HDFC, usually your customer ID).'), { status: 422 });
    throw e;
  }
  const out: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map<number, { x: number; s: string }[]>();
    for (const it of content.items as { str: string; transform: number[] }[]) {
      if (!it.str?.trim()) continue;
      const y = Math.round(it.transform[5] / 2) * 2; // tolerate tiny baseline jitter
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y)!.push({ x: it.transform[4], s: it.str.trim() });
    }
    for (const y of [...rows.keys()].sort((a, b) => b - a)) out.push(rows.get(y)!.sort((a, b) => a.x - b.x).map((i) => i.s).join(' '));
  }
  await task.destroy();
  return out.join('\n');
}
