// L1 结果汇总：读取 run.mjs 生成的原始 JSON，输出可比较的中位数/均值与节省比例。
// 用法：node experiments/turn-reduction/analyze.mjs > experiments/turn-reduction/summary.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const files = process.argv.slice(2);
const resultFiles = files.length
  ? files
  : [
      'experiments/turn-reduction/results/checkout.json',
      'experiments/turn-reduction/results/search-final.json',
    ];

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return null;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}
function mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
function round(value) {
  return value == null ? null : Math.round(value);
}

const out = { generatedAt: new Date().toISOString(), tasks: [] };

for (const file of resultFiles) {
  const absolute = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(absolute)) continue;
  const data = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  const results = data.results || [];
  const groups = new Map();
  for (const r of results) {
    const key = r.task + '|' + r.delayMs + '|' + r.k;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const taskMap = new Map();
  for (const [key, group] of groups) {
    const [taskName, delay, k] = key.split('|');
    if (!taskMap.has(taskName)) taskMap.set(taskName, []);
    taskMap.get(taskName).push({ delay: Number(delay), k: Number(k), group });
  }
  for (const [taskName, delayGroups] of taskMap) {
    const delays = [...new Set(delayGroups.map((d) => d.delay))].sort((a, b) => a - b);
    const kValues = [...new Set(delayGroups.map((d) => d.k))].sort((a, b) => a - b);
    const rows = [];
    for (const delay of delays) {
      const baseline = delayGroups.find((d) => d.delay === delay && d.k === 1)?.group || [];
      const baselineMedian = median(baseline.map((r) => r.totalMs));
      for (const k of kValues) {
        const group = delayGroups.find((d) => d.delay === delay && d.k === k)?.group || [];
        const times = group.map((r) => r.totalMs);
        const savedMs = baselineMedian == null ? null : baselineMedian - median(times);
        const agentRequests = group.length ? group[0].agentRequests : null;
        rows.push({
          delayMs: delay,
          k,
          n: group.length,
          successes: group.filter((r) => r.success && r.finalSeen).length,
          agentRequests,
          medianTotalMs: round(median(times)),
          meanTotalMs: round(mean(times)),
          minTotalMs: times.length ? Math.min(...times) : null,
          maxTotalMs: times.length ? Math.max(...times) : null,
          medianNonDelayMs: round(median(group.map((r) => r.totalMs - r.delaySumMs))),
          medianAgentPhaseMs:
            group.length && group.every((r) => r.requestLog[0]?.kind === 'agent' && r.finalAt != null)
              ? round(median(group.map((r) => r.finalAt - r.requestLog[0].at)))
              : null,
          savedVsK1Ms: round(savedMs),
          savedVsK1Pct: savedMs == null || !baselineMedian ? null : Number(((savedMs / baselineMedian) * 100).toFixed(1)),
          predictedSavedMs:
            baseline.length && agentRequests != null
              ? delay * (baseline[0].agentRequests - agentRequests)
              : null,
        });
      }
    }
    const allSuccess = results
      .filter((r) => r.task === taskName)
      .every((r) => r.success && r.finalSeen);
    out.tasks.push({
      task: taskName,
      file: path.relative(ROOT, absolute).replaceAll('\\', '/'),
      runs: results.filter((r) => r.task === taskName).length,
      allSuccess,
      rows,
    });
  }
}
process.stdout.write(JSON.stringify(out, null, 2));