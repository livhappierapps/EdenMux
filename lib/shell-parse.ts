/**
 * Text handling for the local terminal: quoting, pipes, redirects and paths.
 * No React Native imports, so it can be tested in Node.
 */

/** Backslash escapes a character outside quotes, only \ " $ ` inside "...", and nothing inside '...'. */
function isEscape(input: string, i: number, quote: string): boolean {
  if (input[i] !== '\\' || i + 1 >= input.length || quote === "'") return false;
  return quote === '' || '\\"$`'.includes(input[i + 1]);
}

/** Calls `onPlain` for each character that is not quoted or escaped. */
function scanUnquoted(input: string, onPlain: (ch: string, index: number) => void): void {
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    if (isEscape(input, i, quote)) { i++; continue; }
    const ch = input[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    onPlain(ch, i);
  }
}

export function parseArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let started = false; // so that "" counts as an (empty) argument
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (isEscape(input, i, quote)) {
      // Keep \n and \t as typed: echo turns them into a new line and a tab.
      current += quote === '' && (input[i + 1] === 'n' || input[i + 1] === 't') ? ch + input[i + 1] : input[i + 1];
      started = true;
      i++;
    } else if (quote) {
      if (ch === quote) quote = '';
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** Wraps a value so parseArgs gives back exactly that one argument. */
export function quoteArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The commands joined by `|`, ignoring any inside quotes. */
export function splitPipeline(input: string): string[] {
  const cuts: number[] = [];
  scanUnquoted(input, (ch, i) => { if (ch === '|') cuts.push(i); });
  const parts: string[] = [];
  let from = 0;
  for (const cut of [...cuts, input.length]) {
    parts.push(input.slice(from, cut).trim());
    from = cut + 1;
  }
  return parts;
}

export interface Redirect { command: string; target: string; append: boolean; errors: boolean }

/** Splits `cmd > file`, `cmd >> file` and `cmd 2> file`. Null when there is no redirect. */
export function splitRedirect(input: string): Redirect | null {
  let at = -1;
  scanUnquoted(input, (ch, i) => { if (ch === '>' && at < 0) at = i; });
  if (at < 0) return null;
  const errors = /(^|\s)2$/.test(input.slice(0, at));
  const append = input[at + 1] === '>';
  const [target = '', ...rest] = parseArgs(input.slice(at + (append ? 2 : 1)));
  const before = input.slice(0, errors ? at - 1 : at).trim();
  return { command: [before, ...rest.map(quoteArg)].join(' '), target, append, errors };
}

/**
 * Turns what the user typed into a path under `base`, always ending in "/".
 * Both "/" and "~" mean home, and ".." stops there: nothing outside the app's
 * own files can be reached.
 */
export function resolvePath(base: string, cwd: string, input: string): string {
  const fromHome = input === '~' || input.startsWith('~/') || input.startsWith('/');
  const parts = fromHome ? [] : cwd.replace(base, '').split('/').filter(Boolean);
  for (const seg of input.replace(/^~/, fromHome ? '' : '~').split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return base + parts.map((p) => p + '/').join('');
}

/** Lines of a text file. The newline that ends the file is not an extra line. */
export function toLines(text: string): string[] {
  if (text === '') return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

function expandSet(set: string): string[] {
  const named = set
    .replace(/\[:upper:\]/g, 'A-Z').replace(/\[:lower:\]/g, 'a-z').replace(/\[:digit:\]/g, '0-9')
    .replace(/\[:space:\]/g, ' \t\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  const out: string[] = [];
  const chars = Array.from(named);
  for (let i = 0; i < chars.length; i++) {
    const to = chars[i + 2];
    if (chars[i + 1] === '-' && to !== undefined && chars[i] <= to) {
      for (let c = chars[i].charCodeAt(0); c <= to.charCodeAt(0); c++) out.push(String.fromCharCode(c));
      i += 2;
    } else {
      out.push(chars[i]);
    }
  }
  return out;
}

/** tr: every character is mapped once, so `tr ab ba` swaps them. `to` null deletes. */
export function translate(text: string, from: string, to: string | null): string {
  const source = expandSet(from);
  const target = to === null ? [] : expandSet(to);
  const map = new Map<string, string>();
  source.forEach((ch, i) => {
    if (!map.has(ch)) map.set(ch, to === null ? '' : target[Math.min(i, target.length - 1)] ?? ch);
  });
  return Array.from(text).map((ch) => map.get(ch) ?? ch).join('');
}

/** `-f` lists such as "1,3" and "2-4", as zero-based indexes. Null if it isn't one. */
export function parseFields(list: string): number[] | null {
  const fields: number[] = [];
  for (const part of list.split(',')) {
    const match = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from || to > 10000) return null;
    for (let i = from; i <= to; i++) fields.push(i - 1);
  }
  return fields;
}

export function encodeBase64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeBase64(encoded: string): string {
  const binary = atob(encoded.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function toHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join(' ');
}
