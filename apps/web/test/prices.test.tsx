import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CostSettingsView, PrinterConfigView, PrinterPricesView } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const put = (calls: { method: string; path: string; body: unknown }[], path: string) =>
  calls.find((c) => c.method === 'PUT' && c.path === path)?.body;

describe('Settings: Costs', () => {
  function renderAdmin(view: CostSettingsView, extra: ApiMock = {}, admin = true) {
    const api = mockApi({ ...signedIn(admin), 'GET /api/admin/costs': () => ({ status: 200, body: view }), ...extra });
    return { ...api, ...renderApp('/settings/costs') };
  }
  const stored: CostSettingsView = { currency: 'USD', prices: { PLA: 20 } };

  it('is a tab for admins with its copy', async () => {
    renderAdmin(stored);
    expect(await screen.findByText('Connect printers, the PCs that run them, Discord, and filament prices.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Costs' })).toHaveAttribute('href', '/settings/costs');
    expect(await screen.findByText('Three-letter code, such as USD, EUR or GBP')).toBeInTheDocument();
    expect(screen.getByText('Default price per kg')).toBeInTheDocument();
    expect(screen.getByText('Prices apply to prints that start after you save. A print’s cost uses its filament weights from the slicer and these prices.')).toBeInTheDocument();
    expect(screen.getByLabelText('Material 1')).toHaveValue('PLA');
    expect(screen.getByLabelText('Price per kg 1')).toHaveValue(20);
  });

  it('is hidden from non-admins', async () => {
    const { calls } = renderAdmin(stored, {}, false);
    await screen.findByRole('heading', { name: /not found|isn’t here|find that/i });
    expect(calls.some((c) => c.path === '/api/admin/costs')).toBe(false);
  });

  it('saves the currency and prices, then says Saved.', async () => {
    let now = stored;
    const { calls } = renderAdmin(stored, {
      'GET /api/admin/costs': () => ({ status: 200, body: now }),
      'PUT /api/admin/costs': (b) => {
        now = b as CostSettingsView;
        return { status: 204 };
      },
    });
    const currency = await screen.findByLabelText('Currency');
    await userEvent.clear(currency);
    await userEvent.type(currency, 'eur');
    await userEvent.click(screen.getByRole('button', { name: 'Add material' }));
    await userEvent.type(screen.getByLabelText('Material 2'), 'petg');
    await userEvent.type(screen.getByLabelText('Price per kg 2'), '25.5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put(calls, '/api/admin/costs')).toEqual({ currency: 'EUR', prices: { PLA: 20, PETG: 25.5 } }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('saving marks printer prices and stats out of date', async () => {
    const { queryClient, calls } = renderAdmin(stored, { 'PUT /api/admin/costs': () => ({ status: 204 }) });
    queryClient.setQueryData(['printers', 'p1', 'prices'], { currency: 'USD', installPrices: {}, prices: {} });
    queryClient.setQueryData(['stats', 'month', ''], { prints: 1 });
    queryClient.setQueryData(['printers'], []);
    await userEvent.type(await screen.findByLabelText('Price per kg 1'), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put(calls, '/api/admin/costs')).toEqual({ currency: 'USD', prices: { PLA: 205 } }));
    await waitFor(() => expect(queryClient.getQueryState(['printers', 'p1', 'prices'])?.isInvalidated).toBe(true));
    expect(queryClient.getQueryState(['stats', 'month', ''])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['printers'])?.isInvalidated).toBe(false);
  });

  it('upper-cases a material when it loses focus and removes rows', async () => {
    const { calls } = renderAdmin({ currency: 'USD', prices: { PLA: 20, ABS: 18 } }, { 'PUT /api/admin/costs': () => ({ status: 204 }) });
    const first = await screen.findByLabelText('Material 1');
    await userEvent.clear(first);
    await userEvent.type(first, 'asa');
    await userEvent.tab();
    expect(first).toHaveValue('ASA');
    await userEvent.click(screen.getByRole('button', { name: 'Remove material 2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put(calls, '/api/admin/costs')).toEqual({ currency: 'USD', prices: { ASA: 18 } }));
  });

  it('shows the server’s refusal inline', async () => {
    renderAdmin(stored, { 'PUT /api/admin/costs': () => ({ status: 400, body: { error: 'Use a three-letter currency code, such as USD or EUR' } }) });
    const currency = await screen.findByLabelText('Currency');
    await userEvent.clear(currency);
    await userEvent.type(currency, 'ZZZ');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Use a three-letter currency code, such as USD or EUR')).toBeInTheDocument();
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
  });

  it('refuses a material listed twice without sending it', async () => {
    const { calls } = renderAdmin(stored, { 'PUT /api/admin/costs': () => ({ status: 204 }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Add material' }));
    await userEvent.type(screen.getByLabelText('Material 2'), 'pla');
    await userEvent.type(screen.getByLabelText('Price per kg 2'), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Each material can only be listed once.')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('clears Saved. on any edit, including a currency changed back, but not on a no-op blur', async () => {
    let now = stored;
    renderAdmin(stored, {
      'GET /api/admin/costs': () => ({ status: 200, body: now }),
      'PUT /api/admin/costs': (b) => {
        now = b as CostSettingsView;
        return { status: 204 };
      },
    });
    const currency = await screen.findByLabelText('Currency');
    await userEvent.clear(currency);
    await userEvent.type(currency, 'EUR');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Material 1'));
    await userEvent.tab();
    expect(screen.getByText('Saved.')).toBeInTheDocument();
    await userEvent.type(currency, '{Backspace}');
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
    await userEvent.type(currency, 'R');
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
  });

  it('drops the server’s refusal when a row is edited', async () => {
    renderAdmin(stored, { 'PUT /api/admin/costs': () => ({ status: 400, body: { error: 'Prices are between 0 and 10000 per kg' } }) });
    const price = await screen.findByLabelText('Price per kg 1');
    await userEvent.type(price, '9');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Prices are between 0 and 10000 per kg')).toBeInTheDocument();
    await userEvent.type(price, '1');
    expect(screen.queryByText('Prices are between 0 and 10000 per kg')).not.toBeInTheDocument();
  });

  it('shows a load error with retry', async () => {
    renderAdmin(stored, { 'GET /api/admin/costs': () => ({ status: 500, body: { error: 'Boom' } }) });
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('Printer settings: Filament prices', () => {
  const config: PrinterConfigView = {
    name: 'Voron',
    driver: 'moonraker',
    agent: null,
    model: null,
    config: { host: 'printer.lan', port: 7125, tls: false },
    secretKeys: [],
    requireApproval: false,
    discordShared: false,
    hasDiscordWebhook: false,
    sharedDiscordConfigured: true,
    timelapse: false,
  };
  const prices: PrinterPricesView = { currency: 'USD', installPrices: { PLA: 20, PETG: 25 }, prices: { PLA: 22 } };
  function renderPrinter(view: PrinterPricesView, extra: ApiMock = {}) {
    const api = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Voron')] }),
      'GET /api/printers/p1/config': () => ({ status: 200, body: config }),
      'GET /api/printers/p1/prices': () => ({ status: 200, body: view }),
      ...extra,
    });
    return { ...api, ...renderApp('/printers/p1/settings') };
  }

  it('shows the defaults read-only and the overrides', async () => {
    renderPrinter(prices);
    expect(await screen.findByRole('heading', { name: 'Filament prices' })).toBeInTheDocument();
    expect(screen.getByText('Default: PETG $25.00/kg, PLA $20.00/kg')).toBeInTheDocument();
    expect(screen.getByText('Set a price here to use it on this printer instead of the default.')).toBeInTheDocument();
    expect(screen.getByLabelText('Material 1')).toHaveValue('PLA');
    expect(screen.getByLabelText('Price per kg 1')).toHaveValue(22);
  });

  it('saves the overrides', async () => {
    const { calls } = renderPrinter(prices, { 'PUT /api/printers/p1/prices': () => ({ status: 204 }) });
    await screen.findByRole('heading', { name: 'Filament prices' });
    await userEvent.click(screen.getByRole('button', { name: 'Add material' }));
    await userEvent.type(screen.getByLabelText('Material 2'), 'petg');
    await userEvent.type(screen.getByLabelText('Price per kg 2'), '30');
    const save = screen.getAllByRole('button', { name: 'Save' }).at(-1)!;
    await userEvent.click(save);
    await waitFor(() => expect(put(calls, '/api/printers/p1/prices')).toEqual({ prices: { PLA: 22, PETG: 30 } }));
  });

  it('says when there are no defaults, and drops a refusal on edit', async () => {
    renderPrinter({ currency: 'USD', installPrices: {}, prices: { PLA: 22 } }, { 'PUT /api/printers/p1/prices': () => ({ status: 400, body: { error: 'Prices are between 0 and 10000 per kg' } }) });
    expect(await screen.findByText('No default prices are set.')).toBeInTheDocument();
    const price = screen.getByLabelText('Price per kg 1');
    await userEvent.type(price, '9');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    expect(await screen.findByText('Prices are between 0 and 10000 per kg')).toBeInTheDocument();
    await userEvent.type(price, '1');
    expect(screen.queryByText('Prices are between 0 and 10000 per kg')).not.toBeInTheDocument();
  });

  it('shows an error inline', async () => {
    renderPrinter(prices, { 'PUT /api/printers/p1/prices': () => ({ status: 400, body: { error: 'Prices are between 0 and 10000 per kg' } }) });
    await screen.findByRole('heading', { name: 'Filament prices' });
    const price = screen.getByLabelText('Price per kg 1');
    await userEvent.clear(price);
    await userEvent.type(price, '99999');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    expect(await screen.findByText('Prices are between 0 and 10000 per kg')).toBeInTheDocument();
  });
});
