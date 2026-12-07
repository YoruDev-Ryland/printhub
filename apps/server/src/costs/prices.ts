import { eq } from 'drizzle-orm';
import { normalizeMaterial, type CostSettingsBody } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { meta, printers } from '../db/schema.js';

const CURRENCY_KEY = 'currency';
const PRICES_KEY = 'filament_prices';
const DEFAULT_CURRENCY = 'USD';

function readPrices(json: string | null | undefined): Record<string, number> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'number') out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function setMeta(db: Pick<Db, 'insert'>, key: string, value: string): void {
  db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run();
}

export function getCurrency(db: Pick<Db, 'select'>): string {
  return db.select().from(meta).where(eq(meta.key, CURRENCY_KEY)).get()?.value ?? DEFAULT_CURRENCY;
}

export function getInstallPrices(db: Pick<Db, 'select'>): Record<string, number> {
  return readPrices(db.select().from(meta).where(eq(meta.key, PRICES_KEY)).get()?.value);
}

/** The printer's own prices only, without the install-wide fallback. */
export function getPrinterPrices(db: Pick<Db, 'select'>, printerId: string): Record<string, number> {
  return readPrices(db.select({ json: printers.filamentPricesJson }).from(printers).where(eq(printers.id, printerId)).get()?.json);
}

/** The printer's override for the material, else the install price, else null. */
export function priceFor(db: Pick<Db, 'select'>, printerId: string, material: string | null): number | null {
  const key = material === null ? null : normalizeMaterial(material);
  if (key === null) return null;
  return getPrinterPrices(db, printerId)[key] ?? getInstallPrices(db)[key] ?? null;
}

/** Sets the named parts; a price list replaces the stored one. The body is already validated. */
export function setCostSettings(db: Pick<Db, 'insert'>, body: CostSettingsBody): void {
  if (body.currency !== undefined) setMeta(db, CURRENCY_KEY, body.currency);
  if (body.prices !== undefined) setMeta(db, PRICES_KEY, JSON.stringify(body.prices));
}

export function setPrinterPrices(db: Pick<Db, 'update'>, printerId: string, prices: Record<string, number>): void {
  const json = Object.keys(prices).length === 0 ? null : JSON.stringify(prices);
  db.update(printers).set({ filamentPricesJson: json }).where(eq(printers.id, printerId)).run();
}
