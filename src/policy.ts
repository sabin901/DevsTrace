import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const PolicySchema = z.object({
  publicRoutes: z.array(z.string()).default([]),
  ignorePaths: z.array(z.string()).default([]),
  maxMutants: z.number().int().min(1).max(200).default(25),
  bannedCalls: z.array(z.string()).default([]),
  noFloatMoney: z.boolean().default(true),
});

export type DevsTracePolicy = z.infer<typeof PolicySchema>;

export const DEFAULT_POLICY: DevsTracePolicy = {
  publicRoutes: [],
  ignorePaths: [],
  maxMutants: 25,
  bannedCalls: [],
  noFloatMoney: true,
};

/**
 * Load and strictly validate `.devstracerc.json` from `repoRoot`, returning defaults if absent.
 */
export function loadPolicy(repoRoot: string): DevsTracePolicy {
  const cfgPath = path.join(repoRoot, '.devstracerc.json');
  if (!fs.existsSync(cfgPath)) return { ...DEFAULT_POLICY };

  const raw = fs.readFileSync(cfgPath, 'utf8');
  const parsedJson = JSON.parse(raw) as unknown;
  return PolicySchema.parse(parsedJson);
}
