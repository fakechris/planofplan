/**
 * Identifiers pulled out of message text at index time (INV-1608).
 *
 * The trigram full-text index matches substrings: "INV-1008" also lands on
 * "INV-10085", a 7-character sha cannot be told from a longer hex run, and a
 * path buried in a command competes with every other path for rank. The entity
 * table gives those tokens an exact channel: a query term that is an identifier
 * is looked up here by kind and value instead of being ranked as free text.
 *
 * Only what the full-text index already sees goes in (visible text and shell
 * commands, after redaction): entities never reveal text that is not indexed.
 */

export type EntityKind = 'inv' | 'sha' | 'uuid' | 'path' | 'pr' | 'ref' | 'error';

export interface MessageEntity {
  kind: EntityKind;
  /** Canonical form the query side must reproduce (see entityTerms in message-query.ts). */
  value: string;
}

/** A message with hundreds of paths (a build log) does not need every one indexed. */
export const MAX_ENTITIES_PER_MESSAGE = 200;

const INV_RE = /\bINV-(\d{1,7})\b/gi;
const UUID_RE = /(?<![0-9a-f])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f-])/gi;
const SHA_RE = /(?<![0-9a-z_])[0-9a-f]{7,40}(?![0-9a-z])/gi;
const PR_RE = /(?<![A-Za-z0-9_&#])#(\d{3,5})(?!\d)/g;
const REF_RE = /\b(?:ovp:\/\/|inv:|pop:)[A-Za-z0-9][A-Za-z0-9._:#@/-]*/gi;
const ERROR_RE = /\b[A-Za-z_][A-Za-z0-9_]*(?:Error|Exception|Timeout)\b/g;
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]}，。；）】]+/gi;
// anchored (one segment is enough) or unanchored with at least one slash
const PATH_RE = /(?:(?:~\/|\.{1,2}\/|\/)[A-Za-z0-9_@+.~-]+(?:\/[A-Za-z0-9_@+.~-]+)*|[A-Za-z0-9_@+.~-]+(?:\/[A-Za-z0-9_@+.~-]+)+)(?::\d+(?:-\d+)?)?(?![A-Za-z0-9_/-])/g;

type Span = { start: number; end: number };

function overlaps(spans: Span[], start: number, end: number): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

/** An unanchored two-segment candidate is a path only with a file extension; "and/or" is prose. */
function pathValue(raw: string): string | null {
  const value = raw.replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '');
  const segments = value.split('/');
  const anchored = value.startsWith('/') || value.startsWith('~') || raw.startsWith('./');
  if (anchored || segments.length > 2) return value;
  return /\.[A-Za-z0-9]{1,10}$/.test(value) ? value : null;
}

export function extractEntities(text: string): MessageEntity[] {
  const out: MessageEntity[] = [];
  const seen = new Set<string>();
  const push = (kind: EntityKind, value: string): void => {
    if (out.length >= MAX_ENTITIES_PER_MESSAGE) return;
    const key = `${kind}\u0000${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, value });
  };
  if (!text) return out;

  const uuidSpans: Span[] = [];
  for (const match of text.matchAll(UUID_RE)) {
    uuidSpans.push({ start: match.index, end: match.index + match[0].length });
    push('uuid', match[0].toLowerCase());
  }
  for (const match of text.matchAll(SHA_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    // hex runs inside a uuid are not commits; all-digit runs are timestamps, not shas;
    // odd lengths between 17 and 39 are hex dumps of binary (PNG chunk CRCs and the like)
    if (overlaps(uuidSpans, start, end)) continue;
    if (match[0].length > 16 && match[0].length !== 40) continue;
    if (!/[a-f]/.test(match[0]) || !/\d/.test(match[0])) continue;
    push('sha', match[0].toLowerCase());
  }
  for (const match of text.matchAll(INV_RE)) push('inv', `INV-${match[1]}`);
  for (const match of text.matchAll(PR_RE)) push('pr', `#${match[1]}`);
  for (const match of text.matchAll(REF_RE)) push('ref', match[0].replace(/^(ovp|inv|pop)/i, (scheme) => scheme.toLowerCase()));
  for (const match of text.matchAll(ERROR_RE)) push('error', match[0]);
  const urlSpans: Span[] = [];
  for (const match of text.matchAll(URL_RE)) urlSpans.push({ start: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(PATH_RE)) {
    const start = match.index;
    if (overlaps(urlSpans, start, start + match[0].length)) continue;
    const value = pathValue(match[0]);
    if (value) push('path', value);
  }
  return out;
}
