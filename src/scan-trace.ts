/**
 * 扫描相位追踪(运维排障用):PLANOFPLAN_SCAN_TRACE=1 时向 stderr 打相位耗时与
 * 内存水位,平时零成本。定位重扫内存/耗时回归(INV-1329、INV-4005)用。
 *
 * - 每行带 rss、heap(已用/总量)与 external(字符串存储、ArrayBuffer 等):单看
 *   RSS 分不清驻留与碎片。
 * - macOS 上再带 phys_footprint:RSS 里大半是已释放、尚未归还内核的可回收页,
 *   驻留要看这个数。它要起子进程,最多 5 秒采一次,其余时候沿用上一次的值(带 ≈)。
 * - PLANOFPLAN_SCAN_TRACE_GC=1 时每个相位点先强制回收再打:把"驻留"与"还没来得及
 *   回收的垃圾"分开看(只用于排障,会拖慢扫描)。
 */
import { execFileSync } from 'node:child_process';

const SCAN_TRACE = process.env.PLANOFPLAN_SCAN_TRACE === '1';
const SCAN_TRACE_GC = process.env.PLANOFPLAN_SCAN_TRACE_GC === '1';
const SCAN_TRACE_FORCE_FOOTPRINT = SCAN_TRACE_GC;

let scanTraceStartedAt = Date.now();
let scanTraceFootprint: { at: number; mb: number } | null = null;

/** macOS 的 phys_footprint;没有 footprint 工具(非 macOS)或读不到时返回 null。 */
function readFootprintMb(): number | null {
  try {
    const out = execFileSync('/usr/bin/footprint', ['-p', String(process.pid)], { encoding: 'utf8' });
    const match = out.match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/);
    if (!match) return null;
    return Math.round(Number(match[1]) * (match[2] === 'GB' ? 1024 : match[2] === 'KB' ? 1 / 1024 : 1));
  } catch {
    return null;
  }
}

export function scanTrace(phase: string): void {
  if (!SCAN_TRACE) return;
  const elapsedS = ((Date.now() - scanTraceStartedAt) / 1000).toFixed(1);
  const mb = (bytes: number): number => Math.round(bytes / 1_048_576);
  if (SCAN_TRACE_GC) Bun.gc(true);
  const memory = process.memoryUsage();
  const now = Date.now();
  if (SCAN_TRACE_FORCE_FOOTPRINT || !scanTraceFootprint || now - scanTraceFootprint.at >= 5_000) {
    const value = readFootprintMb();
    if (value !== null) scanTraceFootprint = { at: now, mb: value };
  }
  const fresh = scanTraceFootprint != null && now - scanTraceFootprint.at < 1_000;
  const footprint = scanTraceFootprint ? ` footprint${fresh ? '=' : '≈'}${scanTraceFootprint.mb}MB` : '';
  console.error(`[scan-trace] +${elapsedS}s ${phase} rss=${mb(memory.rss)}MB heap=${mb(memory.heapUsed)}/${mb(memory.heapTotal)}MB ext=${mb(memory.external ?? 0)}MB${footprint}`);
  scanTraceStartedAt = Date.now();
}
