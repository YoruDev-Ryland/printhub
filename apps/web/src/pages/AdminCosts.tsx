import { useState } from 'react';
import { Field, FormError } from '../components/Field';
import { PriceList } from '../components/PriceList';
import { useCostSettings, useSaveCostSettings } from '../lib/prices';

/** Settings → Costs (site admins): the install's currency and default price per kg for each material. */
export function AdminCosts() {
  const view = useCostSettings();
  const save = useSaveCostSettings();
  const [currency, setCurrency] = useState<string | null>(null);
  const [currencyEdits, setCurrencyEdits] = useState(0);
  if (view.isPending) {
    return (
      <div className="panel panel-pad skeleton-stack settings-form" aria-busy="true" aria-label="Loading costs">
        <span className="skeleton" />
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
  const stored = view.data;
  const code = currency ?? stored.currency;
  return (
    <div className="settings-form">
      <PriceList
        title="Costs"
        description={
          <p className="panel-text">Prices apply to prints that start after you save. A print’s cost uses its filament weights from the slicer and these prices.</p>
        }
        lead={
          <Field
            label="Currency"
            value={code}
            maxLength={3}
            autoComplete="off"
            spellCheck={false}
            hint="Three-letter code, such as USD, EUR or GBP"
            onChange={(e) => {
              save.reset();
              setCurrency(e.target.value.toUpperCase());
              setCurrencyEdits((n) => n + 1);
            }}
          />
        }
        leadDirty={code !== stored.currency}
        leadEdits={currencyEdits}
        onEdit={save.reset}
        legend="Default price per kg"
        prices={stored.prices}
        currency={code}
        error={save.error?.message}
        onSave={(prices) => save.mutateAsync({ currency: code, prices })}
      />
    </div>
  );
}
