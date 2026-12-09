import { readFile } from 'node:fs/promises';
import { z } from 'zod';

/** The hub address and the agent key from the environment, for an agent that runs as a container. */
export const HUB_URL_ENV = 'PRINTHUB_HUB_URL';
export const AGENT_KEY_ENV = 'PRINTHUB_AGENT_KEY';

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

/**
 * The config from `PRINTHUB_HUB_URL` and `PRINTHUB_AGENT_KEY`, or null when neither is set (the config file is
 * used then). Both must be set together. Errors name the variable, never its value.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AgentConfig | null {
  const hubUrl = env[HUB_URL_ENV]?.trim();
  const agentKey = env[AGENT_KEY_ENV]?.trim();
  if (!hubUrl && !agentKey) return null;
  if (!hubUrl) throw new AgentConfigError(`${AGENT_KEY_ENV} is set but ${HUB_URL_ENV} is not`);
  if (!agentKey) throw new AgentConfigError(`${HUB_URL_ENV} is set but ${AGENT_KEY_ENV} is not`);
  const parsed = AgentConfigSchema.safeParse({ hubUrl, agentKey });
  if (!parsed.success) {
    const names: Record<string, string> = { hubUrl: HUB_URL_ENV, agentKey: AGENT_KEY_ENV };
    const issues = parsed.error.issues.map((i) => `${names[String(i.path[0])] ?? 'environment'}: ${i.message.replace('hubUrl', HUB_URL_ENV).replace('agentKey', AGENT_KEY_ENV)}`);
    throw new AgentConfigError(`The agent's environment is invalid: ${issues.join('; ')}`);
  }
  return parsed.data;
}
