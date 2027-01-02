import { createHash } from 'node:crypto';
import { entityClause, identifierTerms, isFtsQueryError, likeAllTerms, likeClauses, likeSnippet, planMessageQuery, searchableRowSql, visibleHighlights, type IdentifierTerm, type MessageQueryPlan } from './message-query.ts';
import { statSync } from 'node:fs';
import type { Store } from './db.ts';
import type { Hono } from 'hono';
import { wholeMtimeMs } from './mtime.ts';

export interface SourceRef {
  provider: string;
  session_id: string;
  message_id: string;
  source_seq: number;
  source_revision: string;
  parser_version: number | null;
}
export const SOURCE_REF_SCHEMA = {
  type: 'object',
  properties: {
    provider: { type: 'string' }, session_id: { type: 'string' }, message_id: { type: 'string' },
    source_seq: { type: 'integer' }, source_revision: { type: 'string' }, parser_version: { type: ['integer', 'null'] },
  },
  required: ['provider', 'session_id', 'message_id', 'source_seq', 'source_revision', 'parser_version'],
  additionalProperties: false,
};

export interface MessageEvidenceRow {
  id: string; sessionId: string; seq: number; role: string; kind: string;
  text: string; fullText: string | null; parserVersion: number | null;
  timestamp: number | null; provider: string;
  model: string | null; toolName: string | null;
  sourceFile: string | null; indexedAt: number;
}
const COLUMNS = `m.id, m.session_id AS sessionId, m.seq, m.role, m.kind,
  m.text, m.full_text AS fullText, m.parser_version AS parserVersion,
  m.timestamp, s.provider, m.model, m.tool_name AS toolName, s.source_file AS sourceFile, s.seen_at AS indexedAt`;
const VISIBLE = `NOT EXISTS (SELECT 1 FROM session_user_meta u WHERE u.session_id=s.id
  AND (u.hidden=1 OR u.deleted_at IS NOT NULL))`;

export class MessageEvidenceError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: 400 | 404 | 409 = 400) { super(message); }
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new MessageEvidenceError('INVALID_ARGUMENT', `Expected integer ${min}..${max}`);
  return n;
}

export const MESSAGE_FILTER_SCHEMA = {
  project: { type: 'string', description: 'Exact repository name, URL, root or session cwd' },
  provider: { type: 'string' },
  role: { type: 'string', enum: ['user', 'assistant', 'system', 'tool'] },
  kind: { type: 'string', enum: ['text', 'summary', 'tool_use'] },
  since: { description: 'Inclusive message timestamp: epoch milliseconds or ISO date', type: ['number', 'string'] },
  until: { description: 'Exclusive message timestamp: epoch milliseconds or ISO date', type: ['number', 'string'] },
  exclude: { type: 'string', description: 'Session ID to exclude' },
};

function whereFilters(args: Record<string, unknown>, params: Array<string | number>): string {
  const clauses = [VISIBLE];
  for (const [key, column] of [['provider', 's.provider'], ['role', 'm.role'], ['kind', 'm.kind'], ['exclude', 's.id']]) {
    if (args[key!] === undefined) continue;
    const value = args[key!];
    if (typeof value !== 'string' || !value.trim()) throw new MessageEvidenceError('INVALID_ARGUMENT', `${key} must be non-empty text`);
    if (key === 'role' && !['user', 'assistant', 'system', 'tool'].includes(value)) throw new MessageEvidenceError('INVALID_ARGUMENT', 'Invalid role');
    if (key === 'kind' && !['text', 'summary', 'tool_use'].includes(value)) throw new MessageEvidenceError('INVALID_ARGUMENT', 'Invalid kind');
    clauses.push(`${column} ${key === 'exclude' ? '!=' : '='} ?`);
    params.push(value.trim());
  }
  if (args.project !== undefined) {
    if (typeof args.project !== 'string' || !args.project.trim()) throw new MessageEvidenceError('INVALID_ARGUMENT', 'project must be non-empty text');
    const project = args.project.trim();
    // Build the project session set once, rather than repeating repository lookups
    // for every message hit in a large history.
    clauses.push(`s.id IN (SELECT ps.id FROM sessions ps
      WHERE ps.cwd=? OR ps.git_root=? OR ps.git_url=? OR ps.git_name=? OR ps.id IN
      (SELECT r.session_id FROM session_repos r WHERE r.root=? OR r.url=? OR r.name=?))`);
    params.push(...Array(7).fill(project));
  }
  for (const key of ['since', 'until']) {
    if (args[key] === undefined) continue;
    const value = args[key];
    const ts = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isSafeInteger(ts) || ts < 0) throw new MessageEvidenceError('INVALID_ARGUMENT', `${key} must be epoch milliseconds or an ISO date`);
    clauses.push(`m.timestamp ${key === 'since' ? '>=' : '<'} ?`);
    params.push(ts);
  }
  for (const key of ['active_since', 'active_until']) {
    if (args[key] === undefined) continue;
    const ts = integer(args[key], 0, 0, Number.MAX_SAFE_INTEGER);
    clauses.push(`s.updated_at ${key === 'active_since' ? '>=' : '<'} ?`);
    params.push(ts);
  }
  return clauses.join(' AND ');
}

function sourceRef(row: MessageEvidenceRow): SourceRef {
  const revision = createHash('sha256').update(JSON.stringify([
    row.provider, row.sessionId, row.id, row.seq, row.role, row.kind, row.timestamp,
    row.fullText ?? row.text, row.fullText != null, row.parserVersion,
  ])).digest('hex');
  return { provider: row.provider, session_id: row.sessionId, message_id: row.id, source_seq: row.seq,
    source_revision: `sha256:${revision}`, parser_version: row.parserVersion };
}

function sourceStatus(store: Store, row: MessageEvidenceRow): string {
  if (!row.sourceFile) return 'index_only';
  try {
    const stat = statSync(row.sourceFile);
    const watermark = store.getSessionIndexState(row.sourceFile);
    if (!watermark) return 'present_unverified';
    return stat.size === watermark.size && wholeMtimeMs(stat) === watermark.mtimeMs ? 'indexed_metadata_matches' : 'changed_since_index';
  } catch { return 'missing'; }
}

export function eligibleMessageSessionIds(store: Store, args: Record<string, unknown>): Set<string> {
  const params: Array<string | number> = [];
  const where = whereFilters(args, params);
  const rows = store.db.query(`SELECT DISTINCT s.id FROM sessions s LEFT JOIN session_messages m ON m.session_id=s.id
    WHERE ${where}`).all(...params) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

// ── 查询分通道 (INV-1608) ──────────────────────────────────────────────
//
// Every term of a query is still required (INV-899); what changes is where each
// term is looked up. An identifier term (INV number, sha, path, PR number, uuid,
// cross-system reference, error class) goes to message_entities and matches
// exactly; the remaining terms go to FTS / LIKE as before. A result is tier 2
// when it satisfied an identifier exactly (or carries the whole query verbatim),
// tier 1 otherwise, and `why` names the terms and the channels that found them.

export interface QueryChannels {
  /** The FTS / LIKE plan over the non-identifier terms. */
  plan: MessageQueryPlan;
  identifiers: IdentifierTerm[];
  /** Every term as typed, in query order. */
  terms: string[];
  entitySql: string;
  entityParams: string[];
  mode: string;
}

export function channelsFor(q: string, entitiesReady = true): QueryChannels {
  // before the one-time backfill the entity table is empty: identifier terms would
  // match nothing, so they are looked up as plain text (the pre-INV-1608 behaviour)
  const identifiers = entitiesReady ? identifierTerms(q) : [];
  const identifierTexts = new Set(identifiers.map((term) => term.text.toLowerCase()));
  const rest = q.trim().split(/\s+/).filter((part) => part && !identifierTexts.has(part.toLowerCase()));
  const plan = planMessageQuery(rest.join(' '));
  const clauses = identifiers.map((term) => entityClause(term));
  const base = plan.match != null ? (plan.likes.length > 0 ? 'fts5+like' : 'fts5')
    : plan.likes.length > 0 ? 'like_short_query' : identifiers.length > 0 ? 'entity' : 'none';
  return {
    plan, identifiers, terms: q.trim().split(/\s+/).filter(Boolean),
    entitySql: clauses.map((clause) => ` AND ${clause.sql}`).join(''),
    entityParams: clauses.flatMap((clause) => clause.params),
    mode: identifiers.length > 0 && base !== 'entity' ? `${base}+entity` : base,
  };
}

export interface Why {
  tier: 2 | 1;
  channels: string[];
  terms: string[];
}

/** Why one message matched: identifiers always hit exactly (they were required); the rest are checked against the text. */
export function whyFor(channels: QueryChannels, text: string): Why {
  const lower = (text ?? '').toLowerCase();
  const terms = channels.terms.filter((term) => lower.includes(term.toLowerCase()));
  const list = channels.identifiers.length > 0 ? channels.terms : terms;
  const channelList = [
    ...(channels.identifiers.length > 0 ? ['entity'] : []),
    ...(channels.plan.match != null ? ['fts5'] : []),
    ...(channels.plan.likes.length > 0 ? ['like'] : []),
  ];
  const verbatim = channels.identifiers.length === 0 && channels.terms.length > 1 && lower.includes(channels.terms.join(' ').toLowerCase());
  return { tier: channels.identifiers.length > 0 || verbatim ? 2 : 1, channels: channelList, terms: list };
}

/**
 * Messages matching every term in one statement: FTS phrases for the long
 * terms, LIKE for the short ones (INV-899) and exact entity lookups for the
 * identifiers (INV-1608). Returns the rows and, when FTS rejected the query,
 * re-runs it as LIKEs (INV-904) and says so.
 */
export function rowsMatchingAll(
  store: Store, where: string, params: Array<string | number>, channels: QueryChannels,
  limit: number, offset: number, snippetSize: number,
  /** Web session search only needs the session id and text: skip the sessions join (tests index messages without a session row). */
  loose = false,
): { rows: Array<MessageEvidenceRow & { snippet?: string }>; mode: string; fallbackReason: string | null } {
  const columns = loose ? `m.session_id AS sessionId, m.text` : COLUMNS;
  const sessions = loose ? '' : ' JOIN sessions s ON s.id=m.session_id';
  const order = loose ? 'm.rowid' : 'm.timestamp DESC, m.session_id, m.seq, m.id';
  const likeAll = (patterns: string[]): Array<MessageEvidenceRow & { snippet?: string }> => store.db.query(`SELECT ${columns} FROM session_messages m${sessions}
    WHERE ${where} AND ${searchableRowSql('m')}${patterns.length > 0 ? ` AND ${likeClauses('m.text', patterns.length)}` : ''}${channels.entitySql}
    ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...params, ...patterns, ...channels.entityParams, limit, offset) as Array<MessageEvidenceRow>;
  if (channels.plan.match == null) {
    return { rows: likeAll(channels.plan.likes), mode: channels.mode, fallbackReason: null };
  }
  const shortTerms = channels.plan.likes.length > 0 ? ` AND ${likeClauses('m.text', channels.plan.likes.length)}` : '';
  try {
    // FTS5's rank column supports its ranked scan; a separate bm25 + tie sort
    // forces SQLite to sort all common-term matches before applying LIMIT.
    const rows = store.db.query(`SELECT ${columns}, snippet(session_messages_fts, 0, char(1), char(2), '…', ?) AS snippet
      FROM session_messages_fts JOIN session_messages m ON m.rowid=session_messages_fts.rowid${sessions}
      WHERE ${where}${loose ? '' : ` AND ${searchableRowSql('m')}`} AND session_messages_fts MATCH ?${shortTerms}${channels.entitySql}
      ORDER BY session_messages_fts.rank LIMIT ? OFFSET ?`)
      .all(snippetSize, ...params, channels.plan.match, ...channels.plan.likes, ...channels.entityParams, limit, offset) as Array<MessageEvidenceRow & { snippet: string }>;
    return { rows, mode: channels.mode, fallbackReason: null };
  } catch (error) {
    if (!isFtsQueryError(error)) throw error;
    return { rows: likeAll(likeAllTerms(channels.plan)), mode: `like_fallback${channels.identifiers.length > 0 ? '+entity' : ''}`, fallbackReason: error instanceof Error ? error.message : String(error) };
  }
}

const isFtsMode = (mode: string): boolean => mode.startsWith('fts5');

export function searchMessageEvidence(store: Store, args: Record<string, unknown>) {
  const q = typeof args.q === 'string' ? args.q.trim() : '';
  if (!q || q.length > 500) throw new MessageEvidenceError('INVALID_ARGUMENT', 'q must contain 1..500 characters');
  const limit = integer(args.limit, 20, 1, 100);
  const params: Array<string | number> = [];
  const where = whereFilters(args, params);
  const offset = integer(args.offset, 0, 0, 1_000_000);
  const channels = channelsFor(q, store.messageEntitiesReady());
  const { rows, mode: searchMode, fallbackReason } = rowsMatchingAll(store, where, params, channels, limit + 1, offset, 48);
  return {
    items: rows.slice(0, limit).map((row) => {
      return { source_ref: sourceRef(row), role: row.role, kind: row.kind,
        timestamp: row.timestamp, snippet: visibleHighlights(row.snippet ?? likeSnippet(row.text, channels.plan.terms.length > 0 ? channels.plan.terms : channels.terms, 60)), content_complete: row.fullText != null,
        source_status: sourceStatus(store, row), indexed_at: row.indexedAt,
        why: whyFor(channels, row.text) };
    }),
    truncated: rows.length > limit,
    next_offset: rows.length > limit ? offset + limit : null,
    search_mode: searchMode,
    freshness: 'indexed_snapshot',
    warnings: [
      'Search covers the existing indexed text excerpt (visible text up to 10000 characters); read_message can recover retained full text.',
      'Search pagination is a live view; SourceRef pins message content, not the result list.',
      ...(isFtsMode(searchMode) ? [] : ['LIKE fallback may scan more rows; narrow project/provider/time for large histories.']),
      ...(fallbackReason != null ? [`The full-text index rejected this query (${fallbackReason}); it ran as a LIKE scan instead.`] : []),
      ...(channels.identifiers.length > 0 ? ['Identifier terms (INV numbers, shas, paths, PR numbers, uuids, references, error classes) are matched exactly through the entity channel; why.channels says which channels found each hit.'] : []),
      'Hits in snippets are marked «like this».',
    ],
  };
}

/** Ordinals are view positions; source_seq and SourceRef remain stable across filters. */
export function listMessageEvidencePage(store: Store, sessionId: string, offset: number, limit: number, args: Record<string, unknown>) {
  const params: Array<string | number> = [];
  const where = whereFilters(args, params) + ' AND m.session_id=?';
  params.push(sessionId);
  const total = (store.db.query(`SELECT count(*) AS n FROM session_messages m JOIN sessions s ON s.id=m.session_id WHERE ${where}`)
    .get(...params) as { n: number }).n;
  const rows = store.db.query(`SELECT ${COLUMNS} FROM session_messages m JOIN sessions s ON s.id=m.session_id WHERE ${where}
    ORDER BY m.seq, m.id LIMIT ? OFFSET ?`).all(...params, limit, offset - 1) as MessageEvidenceRow[];
  return { total, rows: rows.map((row) => ({ ...row, source_ref: sourceRef(row) })) };
}
export function readMessageEvidence(store: Store, args: Record<string, unknown>) {
  let filters = args;
  let ref: unknown = args.source_ref;
  let start = integer(args.char_start, 0, 0, Number.MAX_SAFE_INTEGER);
  if (args.cursor !== undefined) {
    if (args.source_ref !== undefined || args.char_start !== undefined || typeof args.cursor !== 'string' || args.cursor.length > 16000) {
      throw new MessageEvidenceError('INVALID_ARGUMENT', 'cursor cannot be combined with source_ref or char_start');
    }
    try {
      const cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8'));
      if (cursor.version !== 1) throw new Error('version');
      ref = cursor.source_ref;
      start = integer(cursor.char_start, 0, 0, Number.MAX_SAFE_INTEGER);
      filters = { ...cursor.filters, ...args };
    } catch { throw new MessageEvidenceError('INVALID_CURSOR', 'Invalid message continuation cursor'); }
  }
  if (!ref || typeof ref !== 'object' || typeof (ref as SourceRef).message_id !== 'string' || typeof (ref as SourceRef).session_id !== 'string') {
    throw new MessageEvidenceError('INVALID_ARGUMENT', 'source_ref from message_search or read_session is required');
  }
  const requested = ref as SourceRef;
  const params: Array<string | number> = [];
  const where = whereFilters(filters, params);
  const row = store.db.query(`SELECT ${COLUMNS} FROM session_messages m JOIN sessions s ON s.id=m.session_id
    WHERE ${where} AND m.id=? AND m.session_id=?`).get(...params, requested.message_id, requested.session_id) as MessageEvidenceRow | null;
  if (!row) throw new MessageEvidenceError('SOURCE_MISSING', 'Message source is unavailable', 404);
  const actual = sourceRef(row);
  if (Object.keys(actual).some((key) => actual[key as keyof SourceRef] !== requested[key as keyof SourceRef])) {
    throw new MessageEvidenceError('STALE_SOURCE', 'Message version or identity changed; search again', 409);
  }
  const archived = filters.allow_archived;
  if (archived !== undefined && ![true, false, 'true', 'false'].includes(archived as boolean | string)) {
    throw new MessageEvidenceError('INVALID_ARGUMENT', 'allow_archived must be boolean');
  }
  const status = sourceStatus(store, row);
  if (status === 'missing' && archived !== true && archived !== 'true') {
    throw new MessageEvidenceError('SOURCE_MISSING', 'Original log is missing. Explicitly set allow_archived=true to read the retained indexed snapshot.', 404);
  }
  const content = row.fullText ?? row.text;
  const limit = integer(args.char_limit, 4000, 2, 16000);
  if (start > content.length || (start > 0 && /[\uD800-\uDBFF]/.test(content[start - 1]!) && /[\uDC00-\uDFFF]/.test(content[start] ?? ''))) {
    throw new MessageEvidenceError('INVALID_RANGE', 'char_start is outside the message or splits a surrogate pair');
  }
  let end = Math.min(content.length, start + limit);
  if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
  const truncated = end < content.length;
  return {
    source_ref: actual, role: row.role, kind: row.kind, text: content.slice(start, end),
    char_start: start, char_end: end, total_chars: content.length, char_unit: 'UTF-16 code units',
    content_complete: row.fullText != null, truncated, freshness: 'indexed_snapshot', source_status: status, indexed_at: row.indexedAt,
    next_cursor: truncated ? Buffer.from(JSON.stringify({ version: 1, source_ref: actual, char_start: end,
      filters: Object.fromEntries([...Object.keys(MESSAGE_FILTER_SCHEMA), 'allow_archived'].filter((key) => filters[key] !== undefined).map((key) => [key, filters[key]])),
    })).toString('base64url') : null,
    warnings: [
      ...(row.fullText == null ? ['Legacy index or tool policy retains an excerpt only; rescan visible text before claiming completeness.'] : []),
      ...(status === 'missing' || status === 'changed_since_index' ? [`Source ${status}; this is retained indexed history, not a fresh read of the original log.`] : []),
    ],
  };
}

export function registerMessageEvidenceRoutes(app: Hono, store: Store): void {
  for (const action of ['search', 'read'] as const) {
    app.get(`/api/messages/${action}`, (c) => {
      try {
        const args: Record<string, unknown> = { ...c.req.query() };
        if (args.source_ref !== undefined) {
          try { args.source_ref = JSON.parse(args.source_ref as string); }
          catch { throw new MessageEvidenceError('INVALID_ARGUMENT', 'source_ref must be JSON'); }
        }
        return c.json(action === 'search' ? searchMessageEvidence(store, args) : readMessageEvidence(store, args));
      } catch (error) {
        if (error instanceof MessageEvidenceError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
        throw error;
      }
    });
  }
}

/** One session's standing in a content search (INV-901, tiers from INV-1608). */
export interface SessionContentHit {
  sessionId: string;
  /**
   * 2: every identifier term hit exactly (or the query appears verbatim in its best
   * message when there are no identifiers); 1: every term hit; 0: only some terms.
   */
  tier: 2 | 1 | 0;
  /** Best FTS rank (lower is better); null when nothing was ranked. */
  bestRank: number | null;
  /** Term-message hits summed over the terms (two terms in one message count twice). */
  hits: number;
  lastHitAt: number | null;
  /** The best-matching message: by rank, or the most recent when nothing was ranked. */
  bestRowid: number;
  /** Query terms that hit this session, in query order. */
  terms: string[];
  /** How many messages contain every term; null unless the session was found by the all-terms query. */
  allTermsMessages: number | null;
  /** Per term, how many of the session's messages contain it (sessions found by the per-term pass). */
  termHits: Array<{ term: string; count: number }>;
  /** Channels that produced hits: entity / fts5 / like. */
  channels: string[];
  /** Some single message contains every term. */
  allInOneMessage: boolean;
}

export interface SessionContentSearch {
  sessions: SessionContentHit[];
  mode: string;
  /** How the list was built, for the caller to tell the user. */
  ranking: {
    /** tier-2 / tier-1 sessions found. */
    strict: number;
    /** tier-0 sessions listed after them (at most TIER0_CAP). */
    partial: number;
    /** tier-0 sessions not listed: too few terms hit, or past the cap. */
    suppressed: number;
    /** Tier-0 needs this many distinct term hits. */
    minTerms: number;
  };
}

const SESSION_HIT_CAP = 500;
const TIER0_CAP = 100;

type AggregateRow = { sessionId: string; r: number; n: number; last: number | null; rid: number };
type ScanRow = { sid: string; rid: number; ts: number | null; mask: number; allRow: number };
type Tally = { terms: string[]; channels: string[]; rank: number; ranked: boolean; hits: number; termCounts: Map<string, number>; last: number | null; best: { rid: number; r: number; ts: number | null } };

/**
 * Content search aggregated per session, ranked by (tier, score) (INV-1608). Every
 * tier is always computed; nothing is held back because a page was already full.
 *
 * Pass 1 is the every-term query of INV-901 (every term in one message, counted
 * per session in SQL, so a long session with hundreds of hits cannot crowd the
 * others out). Its sessions are tier 2 when an identifier hit exactly or the best
 * message carries the whole query verbatim, tier 1 otherwise. FTS runs it when
 * there is a long term; on the LIKE path it falls out of the scan below.
 *
 * Pass 2 looks for the rest: where each term appears on its own, tallied per
 * session — identifiers exactly in message_entities and long terms in FTS (both
 * cheap), short terms in one LIKE scan for all of them at once (it used to be one
 * scan per term). A session where every term appears somewhere is tier 1, one
 * with some terms is tier 0 and is listed only when at least two terms hit (two
 * of the long terms when there are several), so a session that shares one common
 * word with the query is not passed off as a match. How many were held back is
 * reported instead of being silently dropped.
 */
export function searchSessionsByContent(store: Store, args: Record<string, unknown>, q: string): SessionContentSearch {
  const params: Array<string | number> = [];
  const where = whereFilters(args, params);
  const channels = channelsFor(q, store.messageEntitiesReady());
  const aggregate = (from: string, predicate: string, predicateParams: Array<string | number>, rankExpr: string) => store.db.query(
    // One pass over the matches: window functions give each session its best row, hit
    // count and last hit together (a correlated subquery re-ran the match per session).
    `WITH hits AS MATERIALIZED (
       SELECT m.session_id AS sid, m.rowid AS rid, ${rankExpr} AS r, m.timestamp AS ts
       ${from}
       WHERE ${where} AND ${searchableRowSql('m')} AND ${predicate}
     ), ranked AS (
       SELECT sid, rid, r,
         row_number() OVER (PARTITION BY sid ORDER BY r, ts DESC) AS rn,
         count(*) OVER (PARTITION BY sid) AS n,
         max(ts) OVER (PARTITION BY sid) AS last
       FROM hits
     )
     SELECT sid AS sessionId, r AS r, n AS n, last AS last, rid AS rid
     FROM ranked WHERE rn = 1`
  ).all(...predicateParams) as AggregateRow[];
  const FROM_TABLE = 'FROM session_messages m JOIN sessions s ON s.id = m.session_id';
  const FROM_FTS = 'FROM session_messages_fts JOIN session_messages m ON m.rowid = session_messages_fts.rowid JOIN sessions s ON s.id = m.session_id';
  const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const allChannels = [
    ...(channels.identifiers.length > 0 ? ['entity'] : []),
    ...(channels.plan.match != null ? ['fts5'] : []),
    ...(channels.plan.likes.length > 0 ? ['like'] : []),
  ];
  const plan = channels.plan;
  const isShort = (term: string): boolean => [...term].length < 3;

  // ── pass 1: every term in one message ──
  let mode = channels.mode;
  let ranked = false;
  let ftsRan = false;
  const best = new Map<string, { r: number; n: number; last: number | null; rid: number; ts: number }>();
  if (plan.match != null) {
    try {
      const shortTerms = plan.likes.length > 0 ? ` AND ${likeClauses('m.text', plan.likes.length)}` : '';
      ranked = true;
      ftsRan = true;
      for (const row of aggregate(FROM_FTS, `session_messages_fts MATCH ?${shortTerms}${channels.entitySql}`, [...params, plan.match, ...plan.likes, ...channels.entityParams], 'session_messages_fts.rank')) {
        best.set(row.sessionId, { r: row.r, n: row.n, last: row.last, rid: row.rid, ts: row.last ?? 0 });
      }
    } catch (error) {
      if (!isFtsQueryError(error)) throw error;
      mode = `like_fallback${channels.identifiers.length > 0 ? '+entity' : ''}`;
    }
  } else if (plan.terms.length === 0) {
    // identifiers only: the entity channel drives the aggregate and there is nothing to scan
    for (const row of aggregate(FROM_TABLE, `1 = 1${channels.entitySql}`, [...params, ...channels.entityParams], '-coalesce(m.timestamp, 0)')) {
      best.set(row.sessionId, { r: row.r, n: row.n, last: row.last, rid: row.rid, ts: row.last ?? 0 });
    }
  }
  // which terms the LIKE scan tallies: the short ones when FTS ran, every term when it did
  // not (pass 1 needs them all there). A one-character term tallies nothing either way, and
  // FTS already applied it to pass 1, so it never starts a scan.
  const scanned = ftsRan ? plan.terms.filter((term) => isShort(term) && [...term].length > 1) : [...plan.terms];
  // on the LIKE path pass 1 comes out of the same scan
  const fromScan = !ftsRan && plan.terms.length > 0;

  // ── pass 2: each term on its own, tallied per session ──
  const strict = new Map<string, SessionContentHit>();
  const tallies = new Map<string, Tally>();
  const tally = (sessionId: string, term: string, channel: string, wasRanked: boolean, r: number, n: number, last: number | null, rid: number): void => {
    if (strict.has(sessionId)) return;
    const entry = tallies.get(sessionId) ?? { terms: [], channels: [], rank: 0, ranked: false, hits: 0, termCounts: new Map<string, number>(), last: null, best: { rid, r, ts: last } };
    if (!entry.terms.includes(term)) entry.terms.push(term);
    if (!entry.channels.includes(channel)) entry.channels.push(channel);
    if (wasRanked) { entry.rank += r; entry.ranked = true; }
    entry.hits += n;
    entry.termCounts.set(term, (entry.termCounts.get(term) ?? 0) + n);
    if (last != null && (entry.last == null || last > entry.last)) entry.last = last;
    if (wasRanked || !entry.ranked) {
      if (r < entry.best.r || (r === entry.best.r && (last ?? 0) > (entry.best.ts ?? 0))) entry.best = { rid, r, ts: last };
    }
    tallies.set(sessionId, entry);
  };
  const addRows = (hits: AggregateRow[], term: string, channel: string, wasRanked: boolean): void => {
    for (const row of hits) tally(row.sessionId, term, channel, wasRanked, row.r, row.n, row.last, row.rid);
  };
  // sessions hit by a term the scan does not tally
  const others = new Set<string>();
  for (const term of channels.identifiers) {
    if ([...term.text].length > 1) {
      const clause = entityClause(term);
      const hits = aggregate(FROM_TABLE, clause.sql, [...params, ...clause.params], '0');
      addRows(hits, term.text, 'entity', false);
      for (const hit of hits) others.add(hit.sessionId);
    }
  }
  if (ftsRan) {
    for (const term of new Set(plan.terms.filter((candidate) => !isShort(candidate)))) {
      try {
        const hits = aggregate(FROM_FTS, 'session_messages_fts MATCH ?', [...params, `"${term.replaceAll('"', '""')}"`], 'session_messages_fts.rank');
        addRows(hits, term, 'fts5', true);
        for (const hit of hits) others.add(hit.sessionId);
      } catch (error) {
        if (!isFtsQueryError(error)) throw error;
        const hits = aggregate(FROM_TABLE, "m.text LIKE ? ESCAPE '\\'", [...params, likePattern(term)], '0');
        addRows(hits, term, 'like', false);
        for (const hit of hits) others.add(hit.sessionId);
      }
    }
  }
  // One short term next to terms FTS or the entity channel found: a session can only
  // reach two terms if it is one of those, so the scan seeks through the index to just
  // their messages (when the other term is everywhere, that is most of the index anyway).
  // And when no session hit the other terms at all, there is nothing left to find.
  const alone = ftsRan && scanned.length === 1;
  const narrow = alone && others.size > 0;
  let scan: ScanRow[] = [];
  if (scanned.length > 0 && !(alone && others.size === 0)) {
    const entityAll = channels.identifiers.map((term) => entityClause(term, 't').sql).join(' AND ');
    const entityParams = channels.identifiers.flatMap((term) => entityClause(term).params);
    // one bit per scanned term says which terms the message carries
    const mask = `(${scanned.map((_, i) => `(CASE WHEN m.text LIKE ? ESCAPE '\\' THEN ${1 << i} ELSE 0 END)`).join(' + ')})`;
    scan = store.db.query(
      `SELECT sid, rid, ts, mask, (CASE WHEN mask = ?${entityAll ? ` AND ${entityAll}` : ''} THEN 1 ELSE 0 END) AS allRow
       FROM (SELECT m.session_id AS sid, m.id AS id, m.rowid AS rid, m.timestamp AS ts, ${mask} AS mask
             ${FROM_TABLE}
             WHERE ${where} AND ${searchableRowSql('m')}${narrow ? ' AND m.session_id IN (SELECT value FROM json_each(?))' : ''}) t
       WHERE mask > 0`
    ).all((1 << scanned.length) - 1, ...entityParams, ...scanned.map(likePattern), ...params, ...(narrow ? [JSON.stringify([...others])] : [])) as ScanRow[];
    if (fromScan) {
      // pass 1 on the LIKE path: the most recent message carrying every term is the session's best row
      for (const row of scan) {
        if (!row.allRow) continue;
        const seen = best.get(row.sid);
        if (!seen) { best.set(row.sid, { r: 0, n: 1, last: row.ts, rid: row.rid, ts: row.ts ?? 0 }); continue; }
        seen.n += 1;
        if (row.ts != null && (seen.last == null || row.ts > seen.last)) seen.last = row.ts;
        if ((row.ts ?? 0) > seen.ts) { seen.ts = row.ts ?? 0; seen.rid = row.rid; }
      }
    }
  }

  // pass 1 stands first; the per-term tallies only rank the sessions it did not already cover
  const lowerQuery = q.toLowerCase();
  const textAt = store.db.query('SELECT text FROM session_messages WHERE rowid = ?');
  for (const [sessionId, row] of best) {
    // verbatim: the best message carries the whole query (only meaningful without identifiers, which are exact already)
    const verbatim = channels.identifiers.length === 0 && q.length >= 3
      && String((textAt.get(row.rid) as { text: string | null } | null)?.text ?? '').toLowerCase().includes(lowerQuery);
    strict.set(sessionId, { sessionId, tier: channels.identifiers.length > 0 || verbatim ? 2 : 1,
      bestRank: ranked ? row.r : null, hits: row.n, lastHitAt: row.last, bestRowid: row.rid, terms: [...channels.terms],
      allTermsMessages: row.n, termHits: [], channels: [...allChannels], allInOneMessage: true });
  }
  for (const sessionId of strict.keys()) tallies.delete(sessionId);
  for (const row of scan) {
    if (strict.has(row.sid)) continue;
    for (let i = 0; i < scanned.length; i++) {
      // a one-character term is scanned (pass 1 needs it) but tallies nothing
      if ((row.mask & (1 << i)) && [...scanned[i]!].length > 1) tally(row.sid, scanned[i]!, 'like', false, -(row.ts ?? 0), 1, row.ts, row.rid);
    }
  }

  // a one-character term matches almost everything and ranks nothing: it is not a term here
  const terms = [...new Set([...channels.identifiers.map((term) => term.text), ...plan.terms])].filter((term) => [...term].length > 1);
  const longTerms = plan.terms.filter((term) => !isShort(term)).map((term) => term.toLowerCase());
  const enough = (hit: string[]): boolean => (longTerms.length >= 2 ? hit.filter((term) => longTerms.includes(term)).length : hit.length) >= 2;
  const candidates: SessionContentHit[] = [];
  let suppressed = 0;
  for (const [sessionId, entry] of tallies) {
    // the terms that hit, in query order (the scan meets them in the order the messages do)
    const hitTerms = terms.filter((term) => entry.terms.includes(term));
    const everyTerm = hitTerms.length === terms.length;
    const tier: 2 | 1 | 0 = everyTerm && channels.identifiers.length > 0 && channels.identifiers.every((term) => hitTerms.includes(term.text))
      ? 2 : everyTerm ? 1 : 0;
    if (tier === 0 && !enough(hitTerms)) { suppressed += 1; continue; }
    candidates.push({ sessionId, tier, bestRank: entry.ranked ? entry.rank : null, hits: entry.hits, lastHitAt: entry.last, bestRowid: entry.best.rid,
      terms: hitTerms, allTermsMessages: null, termHits: hitTerms.map((term) => ({ term, count: entry.termCounts.get(term) ?? 0 })),
      channels: entry.channels, allInOneMessage: false });
  }
  const rest = candidates.filter((hit) => hit.tier === 0);
  const partial = rest.sort(byScore).slice(0, TIER0_CAP);
  suppressed += rest.length - partial.length;
  // sessions with every term spread over messages rank after the ones that have them in one message
  for (const hit of candidates) if (hit.tier > 0) strict.set(hit.sessionId, hit);
  const ordered = [...strict.values()].sort(byScore).slice(0, SESSION_HIT_CAP);
  return { sessions: [...ordered, ...partial.slice(0, Math.max(0, SESSION_HIT_CAP - ordered.length))], mode,
    ranking: { strict: ordered.length, partial: partial.length, suppressed, minTerms: 2 } };
}

function byScore(a: SessionContentHit, b: SessionContentHit): number {
  return b.tier - a.tier
    || Number(b.allInOneMessage) - Number(a.allInOneMessage)
    || b.terms.length - a.terms.length
    || (a.bestRank ?? 0) - (b.bestRank ?? 0)
    || b.hits - a.hits
    || (b.lastHitAt ?? 0) - (a.lastHitAt ?? 0)
    || a.sessionId.localeCompare(b.sessionId);
}

/** The search-result item for one message row, with hits marked «like this» and why it matched. */
export function messageEvidenceItem(store: Store, rowid: number, q: string) {
  const row = store.db.query(`SELECT ${COLUMNS} FROM session_messages m JOIN sessions s ON s.id = m.session_id WHERE m.rowid = ?`)
    .get(rowid) as MessageEvidenceRow | null;
  if (!row) return null;
  const channels = channelsFor(q, store.messageEntitiesReady());
  const lower = (row.text ?? '').toLowerCase();
  const terms = channels.terms.filter((term) => lower.includes(term.toLowerCase()));
  return { source_ref: sourceRef(row), role: row.role, kind: row.kind, timestamp: row.timestamp,
    snippet: visibleHighlights(likeSnippet(row.text, channels.terms.length > 0 ? channels.terms : [q], 60)),
    why: { terms, channels: [...(terms.some((term) => channels.identifiers.some((id) => id.text === term)) ? ['entity'] : []), ...(channels.plan.match != null ? ['fts5'] : []), ...(channels.plan.likes.length > 0 ? ['like'] : [])] } };
}
