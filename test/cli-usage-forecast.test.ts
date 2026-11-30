import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { DEFAULT_PLANS } from '../src/config.ts';

const root = join(import.meta.dir, '..');

async function runUsage(home: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, 'src/cli.ts', 'usage', ...args], {
    cwd: root,
    env: { ...process.env, PLANOFPPLAN_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

describe('CLI usage forecast', () => {
  test('人类输出不渲染预测，JSON 仍保留逐窗口预测', async () => {
    const home = mkdtempSync(join(tmpdir(), 'planofplan-cli-forecast-'));
    try {
      const store = openDb(join(home, 'planofplan.db'));
      const plan = DEFAULT_PLANS.find((item) => item.slug === 'antigravity')!;
      store.syncPlan(plan);
      const now = Date.now();
      const t0 = now - 2.5 * 3_600_000;
      for (let index = 0; index < 6; index += 1) {
        store.insertWindows(plan.slug, [{
          window: 'gemini_rolling_5h', label: 'Gemini 5H', used: 20 + index, total: 100,
          unit: 'percent', percentage: 20 + index, resetAt: now + 5 * 3_600_000, note: null,
        }], t0 + index * 30 * 60_000);
      }
      store.close();

      const human = await runUsage(home, ['--provider', plan.slug]);
      expect(human.code).toBe(0);
      expect(human.stderr).toBe('');
      expect(human.stdout).toContain('Gemini 5H');
      expect(human.stdout).not.toContain('预计剩约');
      expect(human.stdout).not.toContain('按此速度会不够');
      expect(human.stdout).not.toContain('百分点');
      expect(human.stdout).not.toContain('置信度');

      const json = await runUsage(home, ['--provider', plan.slug, '--json']);
      expect(json.code).toBe(0);
      const body = JSON.parse(json.stdout) as {
        plans: Array<{ windows: Array<{ forecast?: { ratePerHour: number; expectedToExhaustBeforeReset: boolean; source: string } }> }>;
      };
      expect(body.plans[0]!.windows[0]!.forecast?.ratePerHour).toBeCloseTo(2, 6);
      expect(body.plans[0]!.windows[0]!.forecast?.expectedToExhaustBeforeReset).toBe(false);
      expect(body.plans[0]!.windows[0]!.forecast?.source).toBe('adapter_snapshot');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
