// Just enough SQL scanning to find where quoted text, comments and statements
// end in each dialect. Used by the gateway and by the app (src/api/goapi.ts),
// so a script is cut at the same places on both sides.
//
// `d` is a dialect id: 'postgres' | 'mysql' | 'mssql' | 'sqlite' | 'bangdb'.

const isWord = (ch) => ch !== undefined && /[\w$\u0080-\uffff]/.test(ch);

/** End of the quoted text that starts at `i` (string, identifier, $$ body), or `i` when none does. */
export function quotedEnd(sql, i, d) {
  const ch = sql[i], n = sql.length;
  if (ch === "'" || ch === '"' || (ch === '`' && d !== 'postgres' && d !== 'mssql')) {
    // backslash escapes: MySQL strings and PostgreSQL E'…'
    const backslash = d === 'mysql' ? ch !== '`' : d === 'postgres' && ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !isWord(sql[i - 2]);
    for (let j = i + 1; j < n; j++) {
      if (backslash && sql[j] === '\\') j++;
      else if (sql[j] === ch) { if (sql[j + 1] === ch) j++; else return j + 1; }
    }
    return n;
  }
  if (ch === '[' && (d === 'mssql' || d === 'sqlite' || d === 'bangdb')) {
    for (let j = i + 1; j < n; j++) if (sql[j] === ']') { if (d === 'mssql' && sql[j + 1] === ']') j++; else return j + 1; }
    return n;
  }
  if (ch === '$' && (d === 'postgres' || d === 'bangdb') && !isWord(sql[i - 1])) {
    // $$…$$ or $tag$…$tag$ ($1 placeholders have no closing $)
    const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 66))?.[0];
    if (tag) { const end = sql.indexOf(tag, i + tag.length); return end < 0 ? n : end + tag.length; }
  }
  return i;
}

/** End of the comment that starts at `i` (a line comment ends before its newline), or `i` when none does. */
export function commentEnd(sql, i, d) {
  const ch = sql[i], n = sql.length;
  // MySQL wants a space after --, so that 5--1 is arithmetic
  if ((ch === '-' && sql[i + 1] === '-' && (d !== 'mysql' || i + 2 >= n || /\s/.test(sql[i + 2]))) || (ch === '#' && d === 'mysql')) {
    const j = sql.indexOf('\n', i);
    return j < 0 ? n : j;
  }
  if (ch === '/' && sql[i + 1] === '*') {
    if (d !== 'postgres' && d !== 'mssql') { const j = sql.indexOf('*/', i + 2); return j < 0 ? n : j + 2; }
    let depth = 1, j = i + 2; // these two nest comments
    while (j < n && depth) {
      if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
      else if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
      else j++;
    }
    return j;
  }
  return i;
}

const at = (re, sql, i) => { re.lastIndex = i; return re.exec(sql); };
const GO = /[ \t]*GO[ \t]*(?:--[^\n]*)?\r?(?:\n|$)/iy;
const DELIMITER = /[ \t]*DELIMITER[ \t]+(\S+)[^\n]*(?:\n|$)/iy;
const WORD = /[A-Za-z_][\w$]*/y;
const BLOCK_END = /\s+(?:IF|LOOP|WHILE|REPEAT)\b/iy;
const ROUTINE = /^(?:TRIGGER|PROCEDURE|PROC|FUNCTION|EVENT)$/;
const OTHER_OBJECT = /^(?:TABLE|VIEW|INDEX|DATABASE|SCHEMA|TYPE|SEQUENCE|USER|ROLE|EXTENSION|SERVER|TABLESPACE)$/;

/**
 * Split a script into statements at top-level semicolons. Quotes, comments and
 * the BEGIN … END bodies of triggers and routines are honoured, as are the
 * client commands DELIMITER (MySQL) and GO (SQL Server). Comments are dropped,
 * except MySQL's executable ones. `cuts` receives the [start, end) of every
 * separator (`;`, a GO or DELIMITER line).
 */
export function splitStatements(sql, d, cuts = []) {
  const out = [];
  let cur = '', delim = ';';
  // CREATE … TRIGGER/FUNCTION/…: count BEGIN and CASE against END
  let first = true, creating = false, routine = false, depth = 0, prev = '';
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = ''; first = true; creating = false; routine = false; depth = 0; prev = '';
  };
  for (let i = 0; i < sql.length; ) {
    if (i === 0 || sql[i - 1] === '\n') {
      let m;
      if (d === 'mssql' && (m = at(GO, sql, i))) { flush(); cuts.push([i, i += m[0].length]); continue; }
      if (d === 'mysql' && !cur.trim() && (m = at(DELIMITER, sql, i))) { cur = ''; delim = m[1]; cuts.push([i, i += m[0].length]); continue; }
    }
    let e = commentEnd(sql, i, d);
    if (e > i) {
      if (d === 'mysql' && sql.startsWith('/*!', i)) cur += sql.slice(i, e);
      else if (sql[i] === '/') cur += ' ';
      i = e; continue;
    }
    e = quotedEnd(sql, i, d);
    if (e > i) { cur += sql.slice(i, e); i = e; first = false; continue; }
    if (sql.startsWith(delim, i) && (delim !== ';' || depth <= 0)) { cuts.push([i, i += delim.length]); flush(); continue; }
    const m = isWord(sql[i - 1]) ? null : at(WORD, sql, i);
    if (m) {
      const w = m[0].toUpperCase();
      i += m[0].length;
      cur += m[0];
      if (first) creating = w === 'CREATE' || (w === 'ALTER' && d === 'mssql');
      else if (creating && ROUTINE.test(w)) {
        creating = false; routine = true;
        if (d === 'mssql') depth = Infinity; // T-SQL routines run to the end of their batch
      } else if (creating && OTHER_OBJECT.test(w)) creating = false;
      else if (routine) {
        if (w === 'BEGIN' || (w === 'CASE' && prev !== 'END')) depth++;
        else if (w === 'END' && !at(BLOCK_END, sql, i)) depth--;
      }
      first = false; prev = w;
      continue;
    }
    if (!/\s/.test(sql[i])) first = false;
    cur += sql[i++];
  }
  flush();
  return out;
}

/** T-SQL batches: the parts of a script between GO lines, otherwise unchanged. */
export function splitBatches(sql) {
  const out = [];
  let start = 0;
  for (let i = 0; i < sql.length; ) {
    const m = i === 0 || sql[i - 1] === '\n' ? at(GO, sql, i) : null;
    if (m) { out.push(sql.slice(start, i)); i += m[0].length; start = i; continue; }
    i = Math.max(commentEnd(sql, i, 'mssql'), quotedEnd(sql, i, 'mssql'), i + 1);
  }
  out.push(sql.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Cut a script file into pieces that can be sent one by one. A SQL Server
 * script written with GO keeps its batches whole, since variables live in one.
 */
export function splitScript(sql, d) {
  if (d === 'mssql') { const b = splitBatches(sql); if (b.length > 1) return b; }
  return splitStatements(sql, d);
}
