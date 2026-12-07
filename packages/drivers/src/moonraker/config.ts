import { z } from 'zod';
import { hostSchema } from '../host.js';

export const moonrakerConfigSchema = z.object({
  host: hostSchema,
  port: z.number().int().min(1).max(65535).default(7125),
  tls: z.boolean().default(false),
  /** Base for relative webcam URLs; default `${tls?'https':'http'}://${host}`. */
  webcamBaseUrl: z.url().optional(),
  lightPin: z.string().optional(),
});
export type MoonrakerConfig = z.infer<typeof moonrakerConfigSchema>;

/** Kept apart from the config: never logged, never put in a snapshot or error message. */
export type MoonrakerSecrets = { apiKey?: string };
