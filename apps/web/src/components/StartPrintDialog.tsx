import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Dialog } from 'radix-ui';
import { useNavigate } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  can,
  isStateBlock,
  stateLabel,
  type CheckResult,
  type FileSummary,
  type PrintRequestBody,
  type PrinterSnapshot,
  type PrinterSummary,
  type SlicedPlate,
} from '@printhub/shared';
import { endpoints, fileThumbnailUrl, type CheckRequest } from '../lib/api';
import { formatDuration, formatWeight, useFiles } from '../lib/files';
import { applyJob, usePrintersLive } from '../lib/fleet-live';
import { useQueueActions } from '../lib/queue';
import { queryKeys } from '../lib/session';
import { CameraThumb } from './CameraThumb';
import { CheckList, type CheckState } from './CheckList';
import { FormError } from './Field';
import { FilamentMapping } from './FilamentMapping';
import { RichSelect, type RichOption } from './RichSelect';
import { modeHint, StartPrintActions, type PrintMode } from './StartPrintActions';

const CHECK_DEBOUNCE_MS = 250;
const CANNOT_START = 'Can’t start prints from Printhub';
/** The picker's value for "any printer that fits": no printer id is sent. */
const ANY_PRINTER = '*';

/**
 * Why a printer can't be picked, or null when it can. Busy, offline and bed-not-clear printers stay pickable: a
 * print can wait in the queue for them, and the check says why it can't start now. Only a printer that can never
 * start a print from Printhub (read-only, or no start support) is out. An offline printer reports no capabilities,
 * so its state says nothing about that.
 */
export function unusableReason(snap: PrinterSnapshot | undefined): string | null {
  if (!snap) return 'Connecting…';
  if (snap.state !== 'offline' && !snap.capabilities.commands.start) return snap.capabilities.readOnlyReason ?? CANNOT_START;
  return null;
}

/** The printer to offer first: a usable one that is ready for a job, else any usable one. */
function defaultPrinter(printers: PrinterSummary[], snaps: Map<string, PrinterSnapshot>): string | null {
  const usable = printers.filter((p) => unusableReason(snaps.get(p.id)) === null);
  const free = usable.find((p) => {
    const s = snaps.get(p.id)!;
    return (s.state === 'idle' || s.state === 'finished') && p.activeJob === null;
  });
  return (free ?? usable[0])?.id ?? null;
}

/** `value` once it has stayed the same (by `key`) for `ms`. The first value is taken at once. */
function useDebounced<T>(value: T, key: string, ms: number): { value: T; key: string } {
  const [settled, setSettled] = useState({ value, key });
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    if (key === settled.key) return;
    const t = setTimeout(() => setSettled({ value: latest.current, key }), ms);
    return () => clearTimeout(t);
  }, [key, settled.key, ms]);
  return settled;
}

/** What the check depends on besides the choices: a change re-runs it (the printer frees up, a spool is swapped). */
function snapshotSig(s: PrinterSnapshot | undefined): string {
  if (!s) return '';
  return JSON.stringify([
    s.state,
    s.bedClear,
    s.capabilities.commands.start,
    s.slots.map((x) => [x.id, x.material, x.colorHex, x.feedsTool]),
    s.tools.map((t) => [t.index, t.nozzleDiameterMm, t.slotId]),
  ]);
}

const plateFacts = (p: SlicedPlate) => `${formatDuration(p.estimatedS)} · ${formatWeight(p.weightG)}`;

function PlateThumb({ fileId, plate, className }: { fileId: string; plate: SlicedPlate; className: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className={className} aria-hidden="true">
      {plate.thumbnail && !broken ? (
        <img src={fileThumbnailUrl(fileId, plate.index)} alt="" onError={() => setBroken(true)} />
      ) : (
        <span className="ticks" />
      )}
    </span>
  );
}

function StartPrintForm({
  file,
  printers,
  snapshots,
  initialPrinterId,
  onStarted,
}: {
  file: FileSummary;
  printers: PrinterSummary[];
  snapshots: Map<string, PrinterSnapshot>;
  initialPrinterId?: string;
  onStarted: () => void;
}) {
  const ids = { printer: useId(), plate: useId() };
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { enqueue } = useQueueActions();
  const { meta } = file;

  const [picked, setPicked] = useState<string | null>(initialPrinterId ?? null);
  const anyPrinter = picked === ANY_PRINTER;
  const printerId = anyPrinter ? null : (picked ?? defaultPrinter(printers, snapshots));
  const printer = printers.find((p) => p.id === printerId) ?? null;
  const snap = printerId ? snapshots.get(printerId) : undefined;
  const [plateIndex, setPlateIndex] = useState(meta.plates[0]!.index);
  const plate = meta.plates.find((p) => p.index === plateIndex) ?? meta.plates[0]!;
  const choiceKey = `${printerId}:${plate.index}`;
  // The person's own slot choices, for this printer and plate only; otherwise the hub proposes.
  const [choice, setChoice] = useState<{ key: string; mapping: (string | null)[] } | null>(null);
  const chosenMapping = choice?.key === choiceKey ? choice.mapping : undefined;
  const [bedLeveling, setBedLeveling] = useState(true);
  const [timelapse, setTimelapse] = useState(true);
  const [bedConfirmedFor, setBedConfirmedFor] = useState<string | null>(null);
  const [acceptedFor, setAcceptedFor] = useState<string | null>(null);

  // The check runs 250 ms after the choices settle. Each answer is cached under its own key, so a slow older
  // answer can only ever fill its own key: it never stands in for the current one (and leaving a key aborts it).
  const request: CheckRequest | null = printerId
    ? { printerId, plate: plate.index, ...(chosenMapping ? { mapping: chosenMapping } : {}) }
    : null;
  // The hub's answer also depends on who is asking (an owner may override warnings) and on the printer's state.
  const requestKey = JSON.stringify([request, printer?.grant.role ?? null, snapshotSig(snap)]);
  const debounced = useDebounced(request, requestKey, CHECK_DEBOUNCE_MS);
  const check = useQuery({
    queryKey: ['check', file.id, debounced.key],
    queryFn: async ({ signal }) => ({
      key: `${debounced.value!.printerId}:${debounced.value!.plate}`,
      result: await endpoints.checkFile(file.id, debounced.value!, signal),
    }),
    enabled: debounced.value !== null,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: Infinity,
    gcTime: 30_000,
  });
  const current = debounced.key === requestKey && !check.isFetching && !check.isPlaceholderData;
  // A previous answer for this same printer and plate stays on screen (dimmed) while the next one runs.
  const shown: CheckResult | null = check.data?.key === choiceKey ? check.data.result : null;
  const state: CheckState = !request
    ? 'waiting'
    : !current
      ? 'checking'
      : check.isError
        ? 'error'
        : check.isSuccess
          ? 'done'
          : 'checking';
  const result = state === 'done' ? shown : null;

  // What the hub says about the printer decides the offer. A "not now" block (busy, bed not clear) doesn't stop a
  // queued print; any other block does. An owner decides warnings, so an approval entry just shows them.
  const stateBlocks = shown?.blocks.filter((b) => isStateBlock(b.code)) ?? [];
  const hardBlocks = shown?.blocks.filter((b) => !isStateBlock(b.code)) ?? [];
  const needsApproval = shown?.needsApproval === true;
  const mode: PrintMode = anyPrinter
    ? 'any'
    : !shown || hardBlocks.length > 0
      ? 'unavailable'
      : needsApproval
        ? 'approval'
        : stateBlocks.length > 0
          ? 'queue'
          : 'print';

  const warningsKey = `${choiceKey}:${JSON.stringify(result?.warnings ?? [])}`;
  const accepted = acceptedFor === warningsKey;
  // A tick is for the bed as it was when ticked: a print that ran (or a bed cleared elsewhere) since needs a new look.
  const bedKey = `${printerId}:${snap?.state}:${snap?.bedClear}`;
  const bedConfirmed = bedConfirmedFor === bedKey;
  // A bed tick is for starting right now; a queued print has its bed confirmed when it is its turn.
  const asksBed = mode === 'print';
  const isBambu = printer?.driver === 'bambu';
  const bedAsk = asksBed && shown?.needsBedClearConfirm === true && !shown.blocks.some((b) => b.code === 'bed_not_clear');
  const camera = snap?.capabilities.cameras[0];
  // Only a printer that records timelapses and has a camera makes one, so only then is there anything to choose.
  const offersTimelapse = printer?.timelapse === true && camera !== undefined;

  const start = useMutation({
    mutationFn: (args: { printerId: string; body: PrintRequestBody }) => endpoints.startPrint(args.printerId, args.body),
    onSuccess: async (job, args) => {
      applyJob(queryClient, job);
      onStarted();
      await navigate(`/printers/${encodeURIComponent(args.printerId)}`);
      void queryClient.invalidateQueries({ queryKey: queryKeys.printers });
    },
  });

  const printReady =
    mode === 'print' &&
    result !== null &&
    printerId !== null &&
    result.blocks.length === 0 &&
    (result.warnings.length === 0 || (result.canOverrideWarnings && accepted)) &&
    (!result.needsBedClearConfirm || bedConfirmed) &&
    !start.isPending &&
    !enqueue.isPending;
  const queueReady =
    !start.isPending &&
    !enqueue.isPending &&
    (mode === 'any' ||
      (result !== null &&
        printerId !== null &&
        hardBlocks.length === 0 &&
        (needsApproval || result.warnings.length === 0 || (result.canOverrideWarnings && accepted))));

  // Two clicks in one frame both see the same `ready`: only the first may send.
  const submitting = useRef(false);
  function print() {
    if (submitting.current || !printReady || !result || !printerId) return;
    submitting.current = true;
    const body: PrintRequestBody = {
      fileId: file.id,
      plate: plate.index,
      ...(result.mappingEditable ? { mapping: result.mapping } : {}),
      bedLeveling: isBambu ? bedLeveling : true,
      ...(offersTimelapse ? { timelapse } : {}),
      confirmBedClear: result.needsBedClearConfirm && bedConfirmed,
      acceptWarnings: result.warnings.length > 0 && accepted,
    };
    start.mutate(
      { printerId, body },
      {
        onSettled: () => {
          submitting.current = false;
        },
      },
    );
  }

  function queue() {
    if (submitting.current || !queueReady) return;
    submitting.current = true;
    enqueue.mutate(
      {
        fileId: file.id,
        plate: plate.index,
        printerId,
        ...(!anyPrinter && result?.mappingEditable ? { mapping: result.mapping } : {}),
        bedLeveling: isBambu ? bedLeveling : true,
        ...(offersTimelapse ? { timelapse } : {}),
        acceptWarnings: !needsApproval && !!result && result.warnings.length > 0 && accepted,
      },
      {
        onSuccess: async () => {
          onStarted();
          await navigate('/queue');
        },
        onSettled: () => {
          submitting.current = false;
        },
      },
    );
  }

  // Enter runs the primary action: printing when that is on offer, else queueing.
  const submit = () => (mode === 'print' ? print() : queue());

  const changed = () => {
    start.reset();
    enqueue.reset();
  };

  const printerOptions: RichOption[] = printers.map((p) => {
    const s = snapshots.get(p.id);
    const reason = unusableReason(s);
    return {
      value: p.id,
      label: p.name,
      textValue: p.name,
      disabled: reason !== null && p.id !== printerId,
      aside: <span className={reason ? 'rsel-why' : undefined}>{reason ?? stateLabel(s!)}</span>,
    };
  });
  const anyOption: RichOption = {
    value: ANY_PRINTER,
    label: 'Any compatible printer',
    textValue: 'Any compatible printer',
    aside: <span>First one free</span>,
  };
  const plateOptions: RichOption[] = meta.plates.map((p) => ({
    value: String(p.index),
    textValue: `Plate ${p.index}`,
    label: (
      <span className="sp-plate">
        <PlateThumb fileId={file.id} plate={p} className="sp-plate-thumb" />
        <span>Plate {p.index}</span>
        <span className="sp-plate-facts num">{plateFacts(p)}</span>
      </span>
    ),
  }));

  return (
    <>
      <Header file={file} plate={plate} />
      <form
        className="sp-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="sp-fields">
          <div className="field">
            <label className="field-label" htmlFor={ids.printer}>
              Printer
            </label>
            {printers.length === 0 ? (
              <p className="field-hint">No printer is shared with you for printing yet. Ask a printer’s owner.</p>
            ) : (
              <RichSelect
                id={ids.printer}
                value={anyPrinter ? ANY_PRINTER : printerId}
                options={[anyOption, ...printerOptions]}
                placeholder="Choose a printer"
                onValueChange={(v) => {
                  setPicked(v);
                  changed();
                }}
              />
            )}
          </div>
          {meta.plates.length > 1 && (
            <div className="field">
              <label className="field-label" htmlFor={ids.plate}>
                Plate
              </label>
              <RichSelect
                id={ids.plate}
                value={String(plate.index)}
                options={plateOptions}
                onValueChange={(v) => {
                  setPlateIndex(Number(v));
                  changed();
                }}
              />
            </div>
          )}
        </div>

        {printerId && !anyPrinter && (
          <section className="sp-sec" aria-labelledby={`${ids.printer}-fil`}>
            <h3 className="sp-h" id={`${ids.printer}-fil`}>
              Filament
            </h3>
            {snap && shown ? (
              <FilamentMapping
                filaments={plate.filaments}
                slots={snap.slots}
                tools={snap.tools}
                mapping={chosenMapping ?? shown.mapping}
                editable={shown.mappingEditable}
                onChange={(filamentId, slotId) => {
                  const next = [...(chosenMapping ?? shown.mapping)];
                  next[filamentId - 1] = slotId;
                  setChoice({ key: choiceKey, mapping: next });
                  changed();
                }}
              />
            ) : (
              <div className="skeleton-stack" aria-hidden="true">
                <span className="skeleton" />
              </div>
            )}
          </section>
        )}

        {isBambu && (
          <label className="check sp-opt">
            <input type="checkbox" checked={bedLeveling} onChange={(e) => setBedLeveling(e.target.checked)} />
            <span>Bed leveling</span>
          </label>
        )}

        {offersTimelapse && (
          <label className="check sp-opt">
            <input type="checkbox" checked={timelapse} onChange={(e) => setTimelapse(e.target.checked)} />
            <span>Record a timelapse</span>
          </label>
        )}

        {!anyPrinter && (
          <CheckList
            state={state}
            blocks={hardBlocks}
            notes={[...stateBlocks, ...(needsApproval ? (shown?.warnings ?? []) : [])]}
            warnings={needsApproval ? [] : (shown?.warnings ?? [])}
            okText={mode === 'print' ? 'Ready to print' : 'Fits this printer'}
            error={check.isError ? check.error.message : null}
          />
        )}

        {bedAsk && printer && (
          <div className="sp-confirm">
            {camera && <CameraThumb printerId={printer.id} cameraId={camera.id} alt={`${printer.name}: ${camera.label}`} compact />}
            <label className="check">
              <input
                type="checkbox"
                checked={bedConfirmed}
                required
                onChange={(e) => setBedConfirmedFor(e.target.checked ? bedKey : null)}
              />
              <span>I’ve checked that the bed is clear</span>
            </label>
          </div>
        )}

        {!anyPrinter && !needsApproval && shown && shown.warnings.length > 0 && hardBlocks.length === 0 && (
          <div className="sp-confirm">
            {shown.canOverrideWarnings ? (
              <label className="check">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAcceptedFor(e.target.checked ? warningsKey : null)}
                  disabled={state !== 'done'}
                />
                <span>{mode === 'queue' ? 'Queue anyway' : 'Start anyway'}</span>
              </label>
            ) : (
              <p className="sp-ask">Ask the printer’s owner to start this print</p>
            )}
          </div>
        )}

        {modeHint(mode, printer?.name ?? null) && <p className="sp-hint">{modeHint(mode, printer?.name ?? null)}</p>}

        {start.isError && <FormError>{start.error.message}</FormError>}
        {enqueue.isError && <FormError>{enqueue.error.message}</FormError>}

        <StartPrintActions
          mode={mode}
          canPrint={printReady}
          canQueue={queueReady}
          printing={start.isPending}
          queueing={enqueue.isPending}
          onQueue={queue}
        />
      </form>
    </>
  );
}

/** The file being printed: the chosen plate's preview, the name, and what the plate takes. */
function Header({ file, plate }: { file: FileSummary | undefined; plate: SlicedPlate | undefined }) {
  const facts = file && plate ? (file.meta.plates.length > 1 ? `Plate ${plate.index} · ${plateFacts(plate)}` : plateFacts(plate)) : null;
  return (
    <div className="sp-head">
      {file && plate && <PlateThumb key={plate.index} fileId={file.id} plate={plate} className="sp-thumb" />}
      <div className="sp-head-id">
        <Dialog.Title className="dialog-title sp-title">
          Print <span className="mono">{file?.name ?? 'a file'}</span>
        </Dialog.Title>
        <Dialog.Description className="sp-sub num">
          {file
            ? [facts, file.meta.printerModel ? `sliced for ${file.meta.printerModel}` : null].filter(Boolean).join(' · ')
            : 'Choose a printer and check the filament before it starts.'}
        </Dialog.Description>
      </div>
    </div>
  );
}

/** The dialog's body when the file or the printers aren't there (yet). */
function Placeholder({ file, children }: { file?: FileSummary; children?: ReactNode }) {
  return (
    <>
      <Header file={file} plate={file?.meta.plates[0]} />
      <div className="sp-form">
        {children ?? (
          <div className="skeleton-stack" aria-busy="true" aria-label="Loading">
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        )}
        <div className="dialog-acts">
          <Dialog.Close className="btn" type="button">
            Cancel
          </Dialog.Close>
        </div>
      </div>
    </>
  );
}

/**
 * Start printing an uploaded file: printer, plate, the hub's compatibility check, filament → slot mapping, the
 * bed and the warnings. On success it closes and goes to the printer's page.
 */
export function StartPrintDialog({
  fileId,
  printerId,
  open,
  onOpenChange,
}: {
  fileId: string;
  printerId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const files = useFiles();
  const { summaries, live } = usePrintersLive();
  const file = files.data?.find((f) => f.id === fileId);
  const printers = (summaries.data ?? [])
    .filter((p) => can(p.grant, 'print') && !live.removed.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  let body;
  if (files.isPending || summaries.isPending) body = <Placeholder file={file} />;
  else if (files.isError || summaries.isError) {
    const error = files.error ?? summaries.error;
    body = (
      <Placeholder file={file}>
        <div className="load-error">
          <FormError>{error?.message}</FormError>
          <button type="button" className="btn" onClick={() => void (files.isError ? files.refetch() : summaries.refetch())}>
            Try again
          </button>
        </div>
      </Placeholder>
    );
  } else if (!file) {
    body = (
      <Placeholder>
        <p className="dialog-text">This file isn’t in your files any more.</p>
      </Placeholder>
    );
  } else {
    body = (
      <StartPrintForm
        file={file}
        printers={printers}
        snapshots={live.snapshots}
        initialPrinterId={printerId}
        onStarted={() => onOpenChange(false)}
      />
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog dialog-wide sp">
          {body}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
