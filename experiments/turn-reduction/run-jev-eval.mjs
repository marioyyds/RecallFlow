import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const cfg = JSON.parse(fs.readFileSync('.jev-eval/ai-settings-export.json','utf8'));
const s = cfg.aiSettings || cfg;
const jev = s.jev || {};
const env = { ...process.env,
  TYPESAFE_API_KEY: jev.apiKey || '',
  TYPESAFE_BASE_URL: jev.baseUrl || '',
  TYPESAFE_DEFAULT_MODEL: process.env.TYPESAFE_DEFAULT_MODEL || 'decision-model',
  JEV_EVAL_ROUNDS: process.env.JEV_EVAL_ROUNDS || '1',
};
const r = spawnSync(process.execPath, ['scripts/eval-jev-real.mjs'], { env, stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
