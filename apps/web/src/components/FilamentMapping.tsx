import { slotFeedsTool, slotLabel, toolOf, type FilamentSlot, type SlicedFilament, type Tool } from '@printhub/shared';
import { formatWeight } from '../lib/files';
import { RichSelect, type RichOption } from './RichSelect';


/** Real filament colours, so inline; the striped "empty" swatch when unknown. */
function Swatch({ hex }: { hex: string | null }) {
  return <span className={`swatch${hex ? '' : ' swatch-empty'}`} style={hex ? { background: hex } : undefined} aria-hidden="true" />;
}

function SlotText({ slot, tools }: { slot: FilamentSlot; tools: readonly Tool[] }) {
  return (
    <span className="fmap-slot">
      <Swatch hex={slot.colorHex} />
      <span className="fmap-slot-label">{slotLabel(slot, tools)}</span>
      <span className="fmap-slot-mat">{slot.material ?? 'Empty'}</span>
    </span>
  );
}

/**
 * One row per filament the plate uses: what the slicer asked for, then the printer slot that will feed it. Only
 * slots that feed the filament's nozzle are offered. Read-only when the printer decides (Moonraker: the loaded tool).
 */
export function FilamentMapping({
  filaments,
  slots,
  tools,
  mapping,
  editable,
  disabled,
  onChange,
}: {
  filaments: SlicedFilament[];
  slots: FilamentSlot[];
  tools: Tool[];
  /** Indexed by project filament id - 1. */
  mapping: (string | null)[];
  editable: boolean;
  disabled?: boolean;
  onChange: (filamentId: number, slotId: string) => void;
}) {
  if (filaments.length === 0) return <p className="fmap-none">The file doesn’t say which filaments it uses.</p>;
  return (
    <ul className="fmap">
      {[...filaments]
        .sort((a, b) => a.id - b.id)
        .map((f) => {
          const slotId = mapping[f.id - 1] ?? null;
          const slot = slotId === null ? undefined : slots.find((s) => s.id === slotId);
          const options: RichOption[] = slots
            .filter((s) => slotFeedsTool(s, toolOf(f), tools))
            .map((s) => ({ value: s.id, label: <SlotText slot={s} tools={tools} />, textValue: slotLabel(s, tools) }));
          return (
            <li key={f.id} className="fmap-row">
              <span className="fmap-want">
                <Swatch hex={f.colorHex} />
                <span className="fmap-id">
                  <b>Filament {f.id}</b>
                  <span className="fmap-meta num">
                    {f.material ?? 'Unknown material'}
                    {f.grams !== null && ` · ${formatWeight(f.grams)}`}
                  </span>
                </span>
              </span>
              <span className="fmap-to" aria-hidden="true" />
              {editable ? (
                <RichSelect
                  aria-label={`Slot for filament ${f.id}`}
                  className="fmap-pick"
                  value={slot && options.some((o) => o.value === slot.id) ? slot.id : null}
                  options={options}
                  placeholder={options.length > 0 ? 'Choose a slot' : 'No slot feeds this nozzle'}
                  disabled={disabled || options.length === 0}
                  onValueChange={(v) => onChange(f.id, v)}
                />
              ) : (
                <span className="fmap-fixed">{slot ? <SlotText slot={slot} tools={tools} /> : 'No slot'}</span>
              )}
            </li>
          );
        })}
    </ul>
  );
}
