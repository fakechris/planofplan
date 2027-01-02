import { describe, expect, test } from 'bun:test';
import { extractEntities, MAX_ENTITIES_PER_MESSAGE } from '../src/entities.ts';

const of = (text: string, kind: string): string[] => extractEntities(text).filter((entity) => entity.kind === kind).map((entity) => entity.value);

describe('extractEntities (INV-1608)', () => {
  test('INV ids, case-insensitive, with word boundaries', () => {
    expect(of('修 INV-1608 的时候 inv-1008 也被提到 INV-10085 XINV-1 INV-12345678', 'inv')).toEqual(['INV-1608', 'INV-1008', 'INV-10085']);
  });

  test('git shas of 7 to 40 hex: lowercase, no uuid fragments, no pure digits', () => {
    expect(of('merged d2741B63fbf6744e258702ac0cd3a4ddde7a929d at 25ff711, run 1700000000, sess_966520b3', 'sha')).toEqual([
      'd2741b63fbf6744e258702ac0cd3a4ddde7a929d', '25ff711',
    ]);
    expect(of('thread 0199f2aa-5c1d-7c3e-9a1b-abcdef012345 done', 'sha')).toEqual([]);
    expect(of('thread 0199f2aa-5c1d-7c3e-9a1b-abcdef012345 done', 'uuid')).toEqual(['0199f2aa-5c1d-7c3e-9a1b-abcdef012345']);
    expect(of('IEND 0000000049454e44ae426082 sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789', 'sha')).toEqual([]);
  });

  test('uuids anywhere, including after a session prefix', () => {
    expect(of('zcode:sess_966520b3-936c-468d-9a3d-9906407040d3 and 699F13BA-D3A2-47A1-9E89-72EF2D5F6630', 'uuid')).toEqual([
      '966520b3-936c-468d-9a3d-9906407040d3', '699f13ba-d3a2-47a1-9e89-72ef2d5f6630',
    ]);
  });

  test('paths with depth or an extension; line suffixes dropped; urls and prose excluded', () => {
    expect(of('改 src/sessions.ts:1740 与 web/app.js, see https://example.com/a/b and/or x, y/n, docs/a, ~/.codex/sessions, ./test/x.test.ts', 'path')).toEqual([
      'src/sessions.ts', 'web/app.js', '~/.codex/sessions', 'test/x.test.ts',
    ]);
    expect(of('open /Users/chris/workspace/planofplan/src/db.ts and ../README.md', 'path')).toEqual(['/Users/chris/workspace/planofplan/src/db.ts', '../README.md']);
  });

  test('pull request numbers need three to five digits and no # or & before', () => {
    expect(of('PR #198 merged, ## 123 heading, &#65; not, #12 too short, #123456 too long', 'pr')).toEqual(['#198']);
  });

  test('cross-system references keep their scheme, lowercased', () => {
    expect(of('see pop:claude:agent-1#m1@r2, OVP://source/abc and inv:INV-12)', 'ref')).toEqual(['pop:claude:agent-1#m1@r2', 'ovp://source/abc', 'inv:INV-12']);
    expect(of('inv:INV-12', 'inv')).toEqual(['INV-12']);
  });

  test('error class names', () => {
    expect(of('SQLiteError: database is locked (ToolArgError) TIMEOUT Err exception', 'error')).toEqual(['SQLiteError', 'ToolArgError']);
  });

  test('dedupes, caps per message, and handles empty text', () => {
    expect(extractEntities('INV-5 INV-5 INV-5')).toHaveLength(1);
    expect(extractEntities('')).toEqual([]);
    expect(extractEntities(null as unknown as string)).toEqual([]);
    expect(extractEntities(Array.from({ length: 500 }, (_, i) => `p/dir${i}/file.ts`).join(' '))).toHaveLength(MAX_ENTITIES_PER_MESSAGE);
  });
});
