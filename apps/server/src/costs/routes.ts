import type { FastifyInstance } from 'fastify';
import { CostSettingsBodySchema, PriceListSchema, type CostSettingsView, type PrinterPricesView } from '@printhub/shared';
import { z } from 'zod';
import { audit } from '../audit/log.js';
import { requireAdmin } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { requirePrinterPermission } from '../printers/access.js';
import { getCurrency, getInstallPrices, getPrinterPrices, setCostSettings, setPrinterPrices } from './prices.js';

const PrinterPricesBodySchema = z.object({ prices: PriceListSchema });

export async function costRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  const settingsView = (): CostSettingsView => ({ currency: getCurrency(db), prices: getInstallPrices(db) });

  app.get('/api/admin/costs', { preHandler: requireAdmin }, async (): Promise<CostSettingsView> => settingsView());

  app.put('/api/admin/costs', { preHandler: requireAdmin }, async (req): Promise<CostSettingsView> => {
    const body = parse(CostSettingsBodySchema, req.body);
    db.transaction((tx) => {
      setCostSettings(tx, body);
      const view = { currency: getCurrency(tx), materials: Object.keys(getInstallPrices(tx)).length };
      audit(tx, { userId: req.user!.id, action: 'cost_settings_changed', detail: view });
    });
    return settingsView();
  });

  const printerView = (printerId: string): PrinterPricesView => ({
    currency: getCurrency(db),
    installPrices: getInstallPrices(db),
    prices: getPrinterPrices(db, printerId),
  });

  app.get<{ Params: { id: string } }>('/api/printers/:id/prices', async (req): Promise<PrinterPricesView> => {
    await requirePrinterPermission(req, req.params.id, 'manage');
    return printerView(req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/printers/:id/prices', async (req): Promise<PrinterPricesView> => {
    const printerId = req.params.id;
    const me = await requirePrinterPermission(req, printerId, 'manage');
    const body = parse(PrinterPricesBodySchema, req.body);
    db.transaction((tx) => {
      setPrinterPrices(tx, printerId, body.prices);
      audit(tx, { userId: me.id, printerId, action: 'printer_prices_changed', detail: { materials: Object.keys(body.prices).length } });
    });
    return printerView(printerId);
  });
}
