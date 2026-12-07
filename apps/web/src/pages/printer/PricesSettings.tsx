import { FormError } from '../../components/Field';
import { PriceList } from '../../components/PriceList';
import { formatPrice, usePrinterPrices, useSavePrinterPrices } from '../../lib/prices';

/** A printer's own price per kg for a material (owners), used instead of the install's default. */
export function PricesSettings({ printerId }: { printerId: string }) {
  const view = usePrinterPrices(printerId);
  const save = useSavePrinterPrices(printerId);
  if (view.isPending) {
    return (
      <div className="panel panel-pad skeleton-stack settings-form" aria-busy="true" aria-label="Loading prices">
        <span className="skeleton" />
        <span className="skeleton skeleton-short" />
      </div>
    );
  }
  if (view.isError) {
    return (
      <div className="panel panel-pad load-error settings-form">
        <FormError>{view.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void view.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  const { currency, installPrices, prices } = view.data;
  const defaults = Object.entries(installPrices)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([m, p]) => `${m} ${formatPrice(p, currency)}/kg`);
  return (
    <PriceList
      title="Filament prices"
      headingLevel={3}
      description={
        <>
          <p className="panel-text">Set a price here to use it on this printer instead of the default.</p>
          <p className="panel-text">{defaults.length > 0 ? `Default: ${defaults.join(', ')}` : 'No default prices are set.'}</p>
        </>
      }
      legend="Prices for this printer"
      prices={prices}
      currency={currency}
      error={save.error?.message}
      onEdit={save.reset}
      onSave={(list) => save.mutateAsync(list)}
    />
  );
}
