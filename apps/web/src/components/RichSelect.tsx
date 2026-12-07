import type { ReactNode } from 'react';
import { Select } from 'radix-ui';
import { CheckIcon, ChevronDownIcon } from './Icons';

export interface RichOption {
  value: string;
  /** Shown in the list and, for the chosen option, in the trigger. Its text is the option's accessible name. */
  label: ReactNode;
  /** Shown in the list only, after the label: a reason, a state. */
  aside?: ReactNode;
  disabled?: boolean;
  /** Typeahead text when `label` isn't plain text. */
  textValue?: string;
}

/**
 * A Radix Select for options that need more than text (swatches, thumbnails, a reason it can't be picked).
 * Name it with `id` + a `<label htmlFor>`, or with `aria-label`.
 */
export function RichSelect({
  id,
  'aria-label': ariaLabel,
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  className = '',
}: {
  id?: string;
  'aria-label'?: string;
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly RichOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Select.Root value={value ?? ''} onValueChange={onValueChange} disabled={disabled}>
      <Select.Trigger id={id} aria-label={ariaLabel} className={`input rsel ${className}`.trim()}>
        <span className="rsel-value">
          <Select.Value placeholder={placeholder} />
        </span>
        <Select.Icon className="rsel-icon">
          <ChevronDownIcon size={14} />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="rsel-content" position="popper" sideOffset={4} collisionPadding={8}>
          <Select.Viewport className="rsel-viewport">
            {options.map((o) => (
              <Select.Item key={o.value} value={o.value} disabled={o.disabled} textValue={o.textValue} className="rsel-item">
                <Select.ItemText>
                  <span className="rsel-label">{o.label}</span>
                </Select.ItemText>
                {o.aside && <span className="rsel-aside">{o.aside}</span>}
                <Select.ItemIndicator className="rsel-check">
                  <CheckIcon />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
