/** Helpers for exporting and importing documents (pure, unit-tested). */
import { t } from '../i18n';

export function toCsv(rows: Record<string, unknown>[]): string {
  const cols: string[] = [];
  rows.forEach((r) => Object.keys(r).forEach((k) => { if (!cols.includes(k)) cols.push(k); }));
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map(esc).join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\r\n');
}

/**
 * Parse pasted text as a JSON array, a single JSON object, or JSON Lines.
 * Returns the documents or throws with a line-aware message.
 */
export function parseDocuments(text: string): Record<string, unknown>[] {
  const src = text.trim();
  if (!src) return [];
  if (src.startsWith('[')) {
    const arr = JSON.parse(src);
    if (!Array.isArray(arr)) throw new Error(t('Not a JSON array'));
    return arr.map(asDoc);
  }
  if (src.startsWith('{')) {
    try {
      return [asDoc(JSON.parse(src))];
    } catch {
      /* fall through to JSONL */
    }
  }
  return src.split(/\r?\n/).map((line, i) => {
    const l = line.trim();
    if (!l) return null;
    try {
      return asDoc(JSON.parse(l));
    } catch (e) {
      throw new Error(t('line {n}: {error}', { n: i + 1, error: (e as Error).message }));
    }
  }).filter((d): d is Record<string, unknown> => d !== null);
}

function asDoc(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(t('Some items are not objects'));
  return v as Record<string, unknown>;
}

/** Parse CSV (RFC 4180: quoted fields, doubled quotes, CRLF) into rows of fields. */
export function parseCsv(text: string, sep = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = '';
  let q = false;
  const t = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"') {
        if (t[i + 1] === '"') { f += '"'; i++; } else q = false;
      } else f += ch;
    } else if (ch === '"' && f === '') q = true;
    else if (ch === sep) { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else f += ch;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}

/** CSV with a header row → documents; empty fields become null when `emptyAsNull`. */
export function csvToDocs(text: string, opts: { sep?: string; emptyAsNull?: boolean } = {}): Record<string, unknown>[] {
  const sep = opts.sep ?? (/\t/.test(text.split(/\r?\n/, 1)[0] ?? '') ? '\t' : ',');
  const [head, ...rows] = parseCsv(text, sep);
  if (!head) return [];
  const cols = head.map((h) => h.trim());
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      if (!c) return;
      const v = r[i] ?? '';
      o[c] = v === '' && opts.emptyAsNull !== false ? null : v;
    });
    return o;
  });
}

/** Re-indent JSON text without touching its values (JSON.parse would round integers beyond 2^53). Throws on invalid JSON. */
export function formatJson(text: string): string {
  JSON.parse(text);
  let out = '', depth = 0;
  const line = () => `\n${'  '.repeat(depth)}`;
  const tokens = text.match(JSON_TOKEN) ?? [];
  tokens.forEach((t, i) => {
    if (t === '{' || t === '[') {
      depth++;
      out += tokens[i + 1] === '}' || tokens[i + 1] === ']' ? t : t + line();
    } else if (t === '}' || t === ']') {
      depth--;
      out += tokens[i - 1] === '{' || tokens[i - 1] === '[' ? t : line() + t;
    } else if (t === ',') out += t + line();
    else out += t === ':' ? ': ' : t;
  });
  return out;
}

/** JSON text without its insignificant whitespace; values stay as written. Throws on invalid JSON. */
export function minifyJson(text: string): string {
  JSON.parse(text);
  return (text.match(JSON_TOKEN) ?? []).join('');
}
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** Column names made unique: a JOIN may return "id" twice, and rows are shown as objects. */
export function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let u = n;
    for (let i = 2; seen.has(u); i++) u = `${n} (${i})`;
    seen.add(u);
    return u;
  });
}

/** Primary key of a document as BangDB returns it. */
export function docKey(doc: Record<string, unknown>): string | undefined {
  const v = doc._pk ?? doc.pk ?? doc.key ?? doc._id;
  return v === undefined || v === null ? undefined : String(v);
}

export function downloadText(filename: string, text: string, mime = 'application/json') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
