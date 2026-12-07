import { z } from 'zod';
import { hostSchema } from '../host.js';

export const bambuConfigSchema = z
  .object({
    /** Pasted into the go2rtc camera source, so it must be a plain hostname or IPv4 address (no `#`, `?`, `@`). */
    host: hostSchema,
    verifyCertificate: z.boolean().default(true),
    /** 'direct' = go2rtc's own RTSPS client; 'ffmpeg' = through ffmpeg with wall-clock timestamps (P2S quirk) */
    cameraVia: z.enum(['direct', 'ffmpeg']).default('direct'),
    /**
     * Where prints are uploaded. 'internal': the port-6000 tunnel only. 'usb': the USB stick over FTPS. 'auto': the
     * tunnel when the printer advertises it, else (or when it turns out unavailable) the USB stick.
     */
    storage: z.enum(['auto', 'internal', 'usb']).default('auto'),
  })
  .strict();

const SERIAL_MESSAGE = 'serial: 10–20 letters/digits as shown on the printer';
const ACCESS_CODE_MESSAGE = 'access code: the 8 characters shown on the printer';

/** Never logged, never put in a snapshot or error message. A missing value gets the same message as a malformed one. */
export const bambuSecretsSchema = z.object({
  serial: z.string({ error: SERIAL_MESSAGE }).regex(/^[0-9A-Z]{10,20}$/, SERIAL_MESSAGE),
  accessCode: z.string({ error: ACCESS_CODE_MESSAGE }).regex(/^[0-9A-Za-z]{8}$/, ACCESS_CODE_MESSAGE),
});

export type BambuConfig = z.infer<typeof bambuConfigSchema>;
export type BambuSecrets = z.infer<typeof bambuSecretsSchema>;
