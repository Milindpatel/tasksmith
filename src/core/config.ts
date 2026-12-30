import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const CONFIG_FILE = 'tasksmith.json';

/** A dependency reference: "build" (same package), "^build" (all workspace deps), "pkg#build" (explicit). */
const dependsOnRef = z
  .string()
  .min(1)
  .regex(/^(\^)?[A-Za-z0-9:_.-]+$|^[@A-Za-z0-9/_.-]+#[A-Za-z0-9:_.-]+$/, 'invalid dependsOn reference');

export const taskDefSchema = z
  .object({
    dependsOn: z.array(dependsOnRef).default([]),
    inputs: z.array(z.string().min(1)).default(['**/*']),
    outputs: z.array(z.string().min(1)).default([]),
    env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'invalid env var name')).default([]),
    cache: z.boolean().default(true),
  })
  .strict();

export type TaskDef = z.infer<typeof taskDefSchema>;

export const configSchema = z
  .object({
    workspaces: z.array(z.string().min(1)).min(1),
    globalInputs: z.array(z.string().min(1)).default([]),
    globalEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
    tasks: z.record(z.string().regex(/^[A-Za-z0-9:_.-]+$/), taskDefSchema),
    cacheDir: z.string().default('.tasksmith/cache'),
    maxLocalCacheBytes: z
      .number()
      .int()
      .positive()
      .default(2 * 1024 * 1024 * 1024),
  })
  .strict();

export type Config = z.infer<typeof configSchema>;

/** Per-package overrides that can live in a package.json under the "tasksmith" key. */
export const packageOverrideSchema = z
  .object({
    tasks: z.record(z.string(), taskDefSchema.partial()).default({}),
  })
  .strict();

export type PackageOverride = z.infer<typeof packageOverrideSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
}

export function parseConfig(raw: unknown, source = CONFIG_FILE): Config {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid ${source}:\n${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

export async function loadConfig(root: string): Promise<Config> {
  const file = path.join(root, CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new ConfigError(`No ${CONFIG_FILE} found in ${root}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(json, file);
}

/** Merge a package-level partial override over the root task definition. */
export function mergeTaskDef(base: TaskDef, override: Partial<TaskDef> | undefined): TaskDef {
  if (!override) return base;
  return {
    dependsOn: override.dependsOn ?? base.dependsOn,
    inputs: override.inputs ?? base.inputs,
    outputs: override.outputs ?? base.outputs,
    env: override.env ?? base.env,
    cache: override.cache ?? base.cache,
  };
}
