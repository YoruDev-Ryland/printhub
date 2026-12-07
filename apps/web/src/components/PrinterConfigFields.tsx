import { useId, useState } from 'react';
import { Field } from './Field';
import { ChevronDownIcon } from './Icons';

/**
 * Connection fields per driver, shared by "Add printer" and a printer's Settings tab. They mirror the
 * drivers' config schemas (packages/drivers/src/{moonraker/config.ts,sim/sim-driver.ts}); the server
 * validates with those schemas and its 400 message is shown inline by the caller.
 */

export const DRIVERS = [
  { value: 'moonraker', label: 'Moonraker (Klipper)' },
  { value: 'bambu', label: 'Bambu Lab (LAN)' },
  { value: 'sim', label: 'Simulator' },
] as const;
export type EditableDriver = (typeof DRIVERS)[number]['value'];

export const SIM_PROFILES = [
  { value: 'creator5pro', label: 'Creator 5 Pro' },
  { value: 'h2c', label: 'Bambu H2C' },
  { value: 'p2s', label: 'Bambu P2S' },
] as const;

export const MOONRAKER_DEFAULT_PORT = 7125;

export const BAMBU_CAMERA_VIA = [
  { value: 'direct', label: 'Direct' },
  { value: 'ffmpeg', label: 'Through ffmpeg' },
] as const;

export const BAMBU_STORAGE = [
  { value: 'auto', label: 'Automatic' },
  { value: 'internal', label: 'Internal storage' },
  { value: 'usb', label: 'USB stick' },
] as const;
export type BambuStorage = (typeof BAMBU_STORAGE)[number]['value'];
const isStorage = (v: unknown): v is BambuStorage => BAMBU_STORAGE.some((o) => o.value === v);

/** The form's view of a config: strings for text inputs, so half-typed values survive re-renders. */
export interface ConfigDraft {
  host: string;
  port: string;
  tls: boolean;
  webcamBaseUrl: string;
  lightPin: string;
  profile: string;
  /** Bambu: stored as secrets, never in the config. Empty when editing = keep the current one. */
  serial: string;
  accessCode: string;
  verifyCertificate: boolean;
  cameraVia: 'direct' | 'ffmpeg';
  /** Bambu: where prints are uploaded. */
  storage: BambuStorage;
}

export const emptyDraft = (): ConfigDraft => ({
  host: '',
  port: String(MOONRAKER_DEFAULT_PORT),
  tls: false,
  webcamBaseUrl: '',
  lightPin: '',
  profile: SIM_PROFILES[0].value,
  serial: '',
  accessCode: '',
  verifyCertificate: true,
  cameraVia: 'direct',
  storage: 'auto',
});

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function draftFromConfig(config: Record<string, unknown>): ConfigDraft {
  const d = emptyDraft();
  return {
    host: str(config.host),
    port: typeof config.port === 'number' ? String(config.port) : d.port,
    tls: config.tls === true,
    webcamBaseUrl: str(config.webcamBaseUrl),
    lightPin: str(config.lightPin),
    profile: str(config.profile) || d.profile,
    serial: '',
    accessCode: '',
    verifyCertificate: config.verifyCertificate !== false,
    cameraVia: config.cameraVia === 'ffmpeg' ? 'ffmpeg' : 'direct',
    storage: isStorage(config.storage) ? config.storage : 'auto',
  };
}

/**
 * The config to send. Keys the form doesn't edit (a simulator's `speed`, say) are kept from `base`;
 * empty optional fields are left out so the driver's defaults apply.
 */
export function configFromDraft(
  driver: string,
  draft: ConfigDraft,
  base: Record<string, unknown> = {},
): Record<string, unknown> {
  if (driver === 'sim') return { ...base, profile: draft.profile };
  if (driver === 'bambu') {
    const out: Record<string, unknown> = { ...base, host: draft.host.trim(), verifyCertificate: draft.verifyCertificate, cameraVia: draft.cameraVia };
    // Left out when automatic (the default), so agents that don't announce the print feature, which don't know the key, keep accepting it.
    delete out.storage;
    if (draft.storage !== 'auto') out.storage = draft.storage;
    return out;
  }
  if (driver !== 'moonraker') return base;
  const out: Record<string, unknown> = { ...base, host: draft.host.trim(), tls: draft.tls };
  delete out.port;
  delete out.webcamBaseUrl;
  delete out.lightPin;
  const port = draft.port.trim();
  if (port) out.port = Number(port);
  const webcam = draft.webcamBaseUrl.trim();
  if (webcam) out.webcamBaseUrl = webcam;
  const pin = draft.lightPin.trim();
  if (pin) out.lightPin = pin;
  return out;
}

/**
 * `config` with the driver schema's defaults filled in (moonrakerConfigSchema: port 7125, tls false), so a
 * stored config that leaves them out compares equal to what the form would send for it.
 */
export function configWithDefaults(driver: string, config: Record<string, unknown>): Record<string, unknown> {
  if (driver === 'bambu') {
    return {
      ...config,
      verifyCertificate: config.verifyCertificate ?? true,
      cameraVia: config.cameraVia ?? 'direct',
      storage: config.storage ?? 'auto',
    };
  }
  if (driver !== 'moonraker') return config;
  return { ...config, port: config.port ?? MOONRAKER_DEFAULT_PORT, tls: config.tls ?? false };
}

/**
 * Required fields are filled in (the server still has the last word). A new Bambu printer needs its serial and
 * access code; when editing, both or neither (the server replaces secrets as a whole).
 */
export function draftReady(driver: string, draft: ConfigDraft, mode: 'add' | 'edit' = 'add'): boolean {
  if (driver === 'bambu') {
    if (draft.host.trim() === '') return false;
    const both = draft.serial.trim() !== '' && draft.accessCode.trim() !== '';
    const none = draft.serial.trim() === '' && draft.accessCode.trim() === '';
    return mode === 'add' ? both : both || none;
  }
  return driver !== 'moonraker' || draft.host.trim() !== '';
}

/** Bambu's secrets from the form, or null when none were typed. The serial is upper case on the printer's label. */
export function bambuSecretsFromDraft(draft: ConfigDraft): { serial: string; accessCode: string } | null {
  const serial = draft.serial.trim().toUpperCase();
  const accessCode = draft.accessCode.trim();
  return serial && accessCode ? { serial, accessCode } : null;
}

export function SelectField({
  label,
  value,
  onChange,
  options,
  hint,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly { value: string; label: string }[];
  hint?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <span className="select-wrap select-grow">
        <select
          id={id}
          className="select select-field"
          value={value}
          disabled={disabled}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => onChange(e.target.value)}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDownIcon size={14} />
      </span>
      {hint && (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * Whether a Bambu printer on `agent` may be given an upload target. Agents that don't announce the print feature
 * refuse a config with `storage` and would stop running the printer; while the agent is offline nobody knows,
 * so the choice is hidden then too. null = the hub's built-in agent, which always takes it.
 */
export const agentTakesStorage = (agent: { canPrint: boolean | null } | null | undefined): boolean => !agent || agent.canPrint === true;

export function PrinterConfigFields({
  driver,
  draft,
  onChange,
  disabled,
  secrets = 'new',
  storageChoice = true,
}: {
  driver: string;
  draft: ConfigDraft;
  onChange: (d: ConfigDraft) => void;
  disabled?: boolean;
  /** Bambu's serial and access code: asked for when adding, write-only replacements when editing. */
  secrets?: 'new' | 'replace';
  /** Bambu: offer "Upload to" (see agentTakesStorage). A target already set is always shown, so it can be undone. */
  storageChoice?: boolean;
}) {
  const set = <K extends keyof ConfigDraft>(k: K, v: ConfigDraft[K]) => onChange({ ...draft, [k]: v });
  // Rarely needed: folded away unless the printer already uses them.
  const [moreOpen, setMoreOpen] = useState(
    () => draft.webcamBaseUrl !== '' || draft.lightPin !== '' || draft.cameraVia !== 'direct' || draft.storage !== 'auto',
  );

  if (driver === 'sim') {
    return (
      <SelectField
        label="Profile"
        value={draft.profile}
        options={SIM_PROFILES}
        disabled={disabled}
        onChange={(v) => set('profile', v)}
        hint="Which printer the simulator pretends to be."
      />
    );
  }
  if (driver === 'bambu') {
    const replace = secrets === 'replace';
    const half = replace && (draft.serial.trim() === '') !== (draft.accessCode.trim() === '');
    return (
      <>
        <Field
          label="Host"
          value={draft.host}
          disabled={disabled}
          required
          autoComplete="off"
          spellCheck={false}
          placeholder="192.168.1.50"
          hint="The printer’s IP address as the agent’s PC reaches it, without http:// or a port. Give it a fixed address in your router."
          onChange={(e) => set('host', e.target.value)}
        />
        <Field
          label="Serial"
          value={draft.serial}
          disabled={disabled}
          required={!replace}
          autoComplete="off"
          spellCheck={false}
          placeholder={replace ? 'Unchanged' : undefined}
          hint="On the printer’s screen: Settings → Device. The 15-character serial."
          onChange={(e) => set('serial', e.target.value)}
        />
        <Field
          label="Access code"
          type="password"
          value={draft.accessCode}
          disabled={disabled}
          required={!replace}
          autoComplete="new-password"
          placeholder={replace ? 'Unchanged' : undefined}
          hint="On the printer’s screen: Settings → LAN Only. 8 characters; it changes when LAN Only is turned on again."
          onChange={(e) => set('accessCode', e.target.value)}
        />
        {replace && (
          <p className={`field-hint${half ? ' field-hint-warn' : ''}`}>
            The serial and the access code are stored encrypted and never shown again. They are replaced together: leave
            both empty to keep the current ones.
          </p>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={draft.verifyCertificate}
            disabled={disabled}
            onChange={(e) => set('verifyCertificate', e.target.checked)}
          />
          <span>Verify certificate</span>
        </label>
        <p className="field-hint check-hint">
          Checks the printer’s certificate against Bambu’s CA and that its name is the serial. Turn it off only for
          firmware you have confirmed is genuine.
        </p>
        <details className="more-opts" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
          <summary>Advanced</summary>
          <div className="more-opts-body">
            <SelectField
              label="Camera via"
              value={draft.cameraVia}
              options={BAMBU_CAMERA_VIA}
              disabled={disabled}
              onChange={(v) => set('cameraVia', v === 'ffmpeg' ? 'ffmpeg' : 'direct')}
              hint="Leave it on Direct. If the P2S camera stutters or freezes, try Through ffmpeg."
            />
            {(storageChoice || draft.storage !== 'auto') && (
              <SelectField
                label="Upload to"
                value={draft.storage}
                options={BAMBU_STORAGE}
                disabled={disabled}
                onChange={(v) => set('storage', isStorage(v) ? v : 'auto')}
                hint="Where Printhub puts a file before it starts printing. Automatic uses the printer’s internal storage when it offers it, else the USB stick."
              />
            )}
          </div>
        </details>
      </>
    );
  }
  if (driver !== 'moonraker') {
    return <p className="field-hint">This driver has no connection settings you can change here.</p>;
  }
  return (
    <>
      <div className="form-row">
        <Field
          label="Host"
          value={draft.host}
          disabled={disabled}
          required
          autoComplete="off"
          spellCheck={false}
          placeholder="voron.local"
          hint="As the PC running it reaches the printer: a name or IP, without http:// or a port."
          onChange={(e) => set('host', e.target.value)}
        />
        <div className="form-row-narrow">
          <Field
            label="Port"
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            className="input num"
            value={draft.port}
            disabled={disabled}
            onChange={(e) => set('port', e.target.value)}
          />
        </div>
      </div>
      <label className="check">
        <input type="checkbox" checked={draft.tls} disabled={disabled} onChange={(e) => set('tls', e.target.checked)} />
        <span>Use HTTPS (TLS)</span>
      </label>
      <details className="more-opts" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
        <summary>Webcam and light</summary>
        <div className="more-opts-body">
          <Field
            label="Webcam base URL (optional)"
            type="url"
            value={draft.webcamBaseUrl}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder="http://voron.local"
            hint="Only if the webcam is served from somewhere other than the host above."
            onChange={(e) => set('webcamBaseUrl', e.target.value)}
          />
          <Field
            label="Light pin (optional)"
            value={draft.lightPin}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder="caselight"
            hint="The Klipper output_pin that switches the light. Empty: a pin named “light” or “led” is used if there is one."
            onChange={(e) => set('lightPin', e.target.value)}
          />
        </div>
      </details>
    </>
  );
}
