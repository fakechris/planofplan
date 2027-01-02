export const CODEX_ROLLOUT_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl(?:\.zst)?$/i;

export function codexThreadFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const name = path.split(/[\\/]/).pop() ?? '';
  return CODEX_ROLLOUT_RE.exec(name)?.[1] ?? null;
}
