import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { CostSettingsBody, CostSettingsView, PrinterPricesView } from '@printhub/shared';
import { api, type ApiError } from './api';
import { statsKeys } from './stats';

export const costSettingsKey = ['admin', 'costs'] as const;
export const printerPricesKey = (printerId: string) => ['printers', printerId, 'prices'] as const;

const printerBase = (printerId: string) => `/api/printers/${encodeURIComponent(printerId)}/prices`;

export function useCostSettings(): UseQueryResult<CostSettingsView, ApiError> {
  return useQuery({ queryKey: costSettingsKey, queryFn: () => api<CostSettingsView>('/api/admin/costs') });
}

export function useSaveCostSettings() {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, CostSettingsBody>({
    mutationFn: (body) => api<null>('/api/admin/costs', { method: 'PUT', body }),
    // Each printer's prices show the defaults and currency, and stats show the currency.
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: costSettingsKey }),
        queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'printers' && q.queryKey[2] === 'prices' }),
        queryClient.invalidateQueries({ queryKey: statsKeys.all }),
      ]),
  });
}

export function usePrinterPrices(printerId: string): UseQueryResult<PrinterPricesView, ApiError> {
  return useQuery({ queryKey: printerPricesKey(printerId), queryFn: () => api<PrinterPricesView>(printerBase(printerId)) });
}

export function useSavePrinterPrices(printerId: string) {
  const queryClient = useQueryClient();
  return useMutation<null, ApiError, Record<string, number>>({
    mutationFn: (prices) => api<null>(printerBase(printerId), { method: 'PUT', body: { prices } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: printerPricesKey(printerId) }),
  });
}

/** The currency's symbol (`$`, `€`), or the code itself when Intl doesn't know it. */
export function currencySymbol(currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? currency;
  } catch {
    return currency;
  }
}

/** An amount in the currency, such as `$20.00`; a plain number with the code when Intl doesn't know it. */
export function formatPrice(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}
