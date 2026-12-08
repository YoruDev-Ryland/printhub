import { readFile } from 'node:fs/promises';
import { z } from 'zod';

/** What the agent stores on disk: nothing else. */
export const AgentConfigSchema = z.object({
  hubUrl: z
    .url({ protocol: /^(https?|wss?)$/, error: 'hubUrl must be an http(s):// or ws(s):// URL' }),
  agentKey: z.string().regex(/^pha_[A-Za-z0-9_-]{43}$/, 'agentKey must be a Printhub agent key (pha_…)'),
  /** The display name given at install, kept so an update keeps it. */
  name: z.string().max(100).optional(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentConfigError';
  }
}

/**
 * Reads and validates the config file. Errors name the file and the problem, never the file's contents
 * (it holds the agent key).
 */
export async function loadConfig(file: string): Promise<AgentConfig> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === 'ENOENT' ? 'not found' : code === 'EACCES' || code === 'EPERM' ? 'not readable (permission denied)' : `not readable (${code ?? 'error'})`;
    throw new AgentConfigError(`Config file ${file} is ${why}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new AgentConfigError(`Config file ${file} is not valid JSON`);
  }
  const parsed = AgentConfigSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message));
    throw new AgentConfigError(`Config file ${file} is invalid: ${issues.join('; ')}`);
  }
  return parsed.data;
}
