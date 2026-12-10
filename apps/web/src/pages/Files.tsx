import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Dialog, ToggleGroup } from 'radix-ui';
import type { FileSummary, StorageView } from '@printhub/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Field, FormError } from '../components/Field';
import { SlicedSwatches } from '../components/FilamentSwatches';
import { ChevronDownIcon, UploadIcon } from '../components/Icons';
import { UploadButton } from '../components/UploadButton';
import { UploadProgress } from '../components/Uploads';
import { fileThumbnailUrl } from '../lib/api';
import { FILE_SORTS, NO_PRINTER_TO_UPLOAD, arrangeFiles, fileStem, fileTotals, formatBytes, formatDuration, formatWeight, useCanUpload, useDeleteFile, useFiles, useRenameFile, useStorage, usedFilaments, type FileScope, type FileSort } from '../lib/files';
import { useStartPrint } from '../lib/start-print';
import { useUploads, type Upload } from '../lib/uploads';

const uploadedOn = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** The first plate's preview, or the neutral tile when the slicer didn't embed one (or it won't load). */
function Thumb({ file }: { file: FileSummary }) {
  const plate = file.meta.plates[0]!;
  const [broken, setBroken] = useState(false);
  if (!plate.thumbnail || broken) {
    return (
      <div className="fthumb fthumb-none">
        <span className="ticks" aria-hidden="true" />
        <span>No preview</span>
      </div>
    );
  }
  return (
    <div className="fthumb">
      <img
        src={fileThumbnailUrl(file.id, plate.index)}
        alt={`Preview of ${file.name}`}
        loading="lazy"
        onError={() => setBroken(true)}
      />
    </div>
  );
}

/** The form inside the rename dialog; mounted per opening, so it always starts from the file's current name. */
function RenameForm({ file, onDone }: { file: FileSummary; onDone: () => void }) {
  const ending = file.name.slice(fileStem(file.name).length);
  const [name, setName] = useState(fileStem(file.name));
  const rename = useRenameFile();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) rename.mutate({ fileId: file.id, name }, { onSuccess: onDone });
  };
  return (
    <form className="form dialog-body" onSubmit={submit} noValidate>
      <Field label="Name" value={name} autoComplete="off" autoFocus maxLength={200} hint={ending ? `Stays a ${ending} file.` : undefined} onChange={(e) => setName(e.target.value)} />
      {rename.isError && <FormError>{rename.error.message}</FormError>}
      <div className="dialog-acts">
        <Dialog.Close className="btn" type="button">
          Cancel
        </Dialog.Close>
        <button type="submit" className="btn btn-primary" disabled={rename.isPending || !name.trim()} aria-busy={rename.isPending}>
          Rename
        </button>
      </div>
    </form>
  );
}

function FileCard({ file }: { file: FileSummary }) {
  const { openStartPrint } = useStartPrint();
  const del = useDeleteFile();
  const [confirming, setConfirming] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const { meta } = file;
  const { seconds, grams } = fileTotals(meta);
  const plates = meta.plates.length;
  return (
    <article className="fcard" aria-label={file.name}>
      <Thumb file={file} />
      <div className="fcard-body">
        <div>
          <h2 className="fcard-name" title={file.name}>
            {file.name}
          </h2>
          <p className="fcard-model">{meta.printerModel ?? 'Unknown printer'}</p>
        </div>
        <p className="fcard-facts num">
          <b>{formatDuration(seconds)}</b>
          <span aria-hidden="true"> · </span>
          <span>{formatWeight(grams)}</span>
        </p>
        <div className="fcard-row">
          <SlicedSwatches filaments={usedFilaments(meta)} />
          {plates > 1 && <span className="chip chip-flat">{plates} plates</span>}
          {(file.printCount ?? 0) > 0 && (
            <span className="fcard-prints num" title={file.lastPrintedAt ? `Last printed ${uploadedOn(file.lastPrintedAt)}` : undefined}>
              Printed {file.printCount === 1 ? 'once' : `${file.printCount} times`}
            </span>
          )}
        </div>
        {del.error && <FormError>{del.error.message}</FormError>}
        <div className="fcard-foot">
          <span className="fcard-date">
            {file.owner && file.mine === false && <b>{file.owner.username}</b>}
            {uploadedOn(file.createdAt)}
          </span>
          {file.canDelete !== false && (
            <button type="button" className="btn btn-sm btn-ghost fcard-rename" onClick={() => setRenaming(true)}>
              Rename
            </button>
          )}
          {file.canDelete !== false && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setConfirming(true)}
              disabled={del.isPending}
              aria-busy={del.isPending}
            >
              {del.isPending ? 'Deleting…' : 'Delete'}
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => openStartPrint(file.id)}>
            Print…
          </button>
        </div>
      </div>
      <Dialog.Root open={renaming} onOpenChange={setRenaming}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog" aria-describedby={undefined}>
            <Dialog.Title className="dialog-title">Rename file</Dialog.Title>
            <RenameForm file={file} onDone={() => setRenaming(false)} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Delete ${file.name}?`}
        description={
          file.mine === false && file.owner
            ? `${file.owner.username} uploaded this. It is removed from Printhub for good, for everyone. Prints already running keep going.`
            : 'It is removed from Printhub for good, for everyone. Prints already running keep going.'
        }
        confirmLabel="Delete file"
        onConfirm={() => del.mutate(file.id)}
      />
    </article>
  );
}

function UploadCard({ upload }: { upload: Upload }) {
  return (
    <article className={`fcard fcard-up${upload.error ? ' fcard-failed' : ''}`} aria-label={upload.name}>
      <div className="fthumb fthumb-none" aria-hidden="true">
        <span className="ticks" />
      </div>
      <div className="fcard-body">
        <UploadProgress upload={upload} />
      </div>
    </article>
  );
}

/**
 * Files dragged anywhere over the page: true while they hover; `onDrop` gets them. The overlay clears on any
 * drop, on dragend and when the window loses focus, so it never sticks after a drag that ended elsewhere.
 */
function useFileDrop(onDrop: (files: File[]) => void, enabled: boolean): boolean {
  const [over, setOver] = useState(false);
  // In a ref, so the count survives the effect re-running mid-drag.
  const depth = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const reset = () => {
      depth.current = 0;
      setOver(false);
    };
    const enter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setOver(true);
    };
    const overFn = (e: DragEvent) => {
      if (carriesFiles(e)) e.preventDefault(); // allows the drop
    };
    const leave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    };
    const drop = (e: DragEvent) => {
      reset();
      if (!carriesFiles(e)) return;
      e.preventDefault(); // never let the browser open the file instead
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0) onDrop(files);
    };
    const handlers: [string, (e: DragEvent) => void][] = [
      ['dragenter', enter],
      ['dragover', overFn],
      ['dragleave', leave],
      ['drop', drop],
      ['dragend', reset],
      ['blur', reset],
    ];
    for (const [type, fn] of handlers) window.addEventListener(type, fn as EventListener);
    return () => {
      for (const [type, fn] of handlers) window.removeEventListener(type, fn as EventListener);
    };
  }, [onDrop, enabled]);
  return enabled && over;
}

function GridSkeleton() {
  return (
    <div className="fgrid" aria-busy="true" aria-label="Loading files">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="fcard fcard-skel">
          <span className="skeleton fthumb" />
          <div className="fcard-body">
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Person colours in a fixed order; a fifth person and beyond share the neutral "Others". */
const SHARE_SLOTS = 4;

/** What uploads take on the server: the total, each person's share of it, and what else the disk holds. */
function StorageStrip({ storage }: { storage: StorageView }) {
  const total = storage.files.bytes;
  const top = storage.byUser.slice(0, SHARE_SLOTS);
  const rest = storage.byUser.slice(SHARE_SLOTS);
  const parts = [
    ...top.map((u, i) => ({ key: u.userId, label: u.username, bytes: u.bytes, count: u.count, slot: i + 1 })),
    ...(rest.length > 0 ? [{ key: 'others', label: `${rest.length} others`, bytes: rest.reduce((n, u) => n + u.bytes, 0), count: rest.reduce((n, u) => n + u.count, 0), slot: 0 }] : []),
  ];
  const facts = [
    storage.timelapses.count > 0 ? `Timelapses take another ${formatBytes(storage.timelapses.bytes)}` : null,
    storage.disk ? `${formatBytes(storage.disk.freeBytes)} free on the server` : null,
  ].filter(Boolean);
  return (
    <section className="panel panel-pad fstore" aria-label="Storage">
      <div className="fstore-head">
        <p className="fstore-total">
          <b className="num">{formatBytes(total)}</b> in {storage.files.count} {storage.files.count === 1 ? 'file' : 'files'}
        </p>
        {facts.length > 0 && <p className="fstore-facts num">{facts.join(' · ')}</p>}
      </div>
      {total > 0 && parts.length > 1 && (
        <>
          <div className="fstore-bar" aria-hidden="true">
            {parts.map((p) => (
              <i key={p.key} className={`fstore-seg fstore-c${p.slot}`} style={{ flexGrow: p.bytes }} title={`${p.label}: ${formatBytes(p.bytes)}`} />
            ))}
          </div>
          <ul className="fstore-key">
            {parts.map((p) => (
              <li key={p.key}>
                <i className={`fstore-dot fstore-c${p.slot}`} aria-hidden="true" />
                {p.label}
                <span className="num">
                  {formatBytes(p.bytes)} · {p.count} {p.count === 1 ? 'file' : 'files'}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function Files() {
  const files = useFiles();
  const storage = useStorage();
  const { uploads, start } = useUploads();
  const canUpload = useCanUpload();
  const dragging = useFileDrop(start, canUpload);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<FileScope>('everyone');
  const [sort, setSort] = useState<FileSort>('newest');
  const shown = useMemo(() => arrangeFiles(files.data ?? [], { query, scope, sort }), [files.data, query, scope, sort]);
  const narrowed = query.trim() !== '' || scope === 'mine';

  const head = (
    <div className="page-head files-head">
      <div>
        <h1 className="sr-only">Files</h1>
        <p className="page-lede">Every sliced file uploaded to Printhub. Anyone here can print any of them.</p>
      </div>
      {canUpload && (
        <UploadButton label="Upload files" multiple onFiles={(f) => start(f)}>
          <UploadIcon />
          Upload files
        </UploadButton>
      )}
    </div>
  );

  const dropTarget = dragging && (
    <div className="dropzone" aria-hidden="true">
      <div className="dropzone-box">
        <UploadIcon size={20} />
        <b>Drop to upload</b>
        <span>Sliced .gcode or .gcode.3mf files</span>
      </div>
    </div>
  );

  const uploadCards = uploads.map((u) => <UploadCard key={u.key} upload={u} />);

  let body;
  if (files.isPending) {
    body = <GridSkeleton />;
  } else if (files.isError) {
    body = (
      <>
        <div className="panel panel-pad load-error">
          <FormError>{files.error.message}</FormError>
          <button type="button" className="btn" onClick={() => void files.refetch()}>
            Try again
          </button>
        </div>
        {uploadCards.length > 0 && <div className="fgrid fgrid-after">{uploadCards}</div>}
      </>
    );
  } else if (files.data.length === 0 && uploads.length === 0) {
    body = (
      <EmptyState title="No files yet.">
        {canUpload ? 'Upload a .gcode or .gcode.3mf sliced in Bambu Studio or OrcaSlicer.' : NO_PRINTER_TO_UPLOAD}
      </EmptyState>
    );
  } else {
    body = (
      <>
        {storage.data && files.data.length > 0 && <StorageStrip storage={storage.data} />}
        <div className="fbar" role="search">
          <input
            type="search"
            className="input fbar-search"
            placeholder="Search by name or person"
            aria-label="Search files"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ToggleGroup.Root type="single" className="seg" aria-label="Whose files" value={scope} onValueChange={(v) => v && setScope(v as FileScope)}>
            <ToggleGroup.Item value="everyone" className="seg-item">
              Everyone
            </ToggleGroup.Item>
            <ToggleGroup.Item value="mine" className="seg-item">
              Mine
            </ToggleGroup.Item>
          </ToggleGroup.Root>
<span className="select-wrap fbar-sort">
          <select className="select" aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as FileSort)}>
            {FILE_SORTS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
            <ChevronDownIcon size={14} />
          </span>
          <span className="fbar-count num" aria-live="polite">
            {narrowed ? `${shown.length} of ${files.data.length}` : files.data.length} {files.data.length === 1 ? 'file' : 'files'}
          </span>
        </div>
        {shown.length === 0 && uploads.length === 0 ? (
          <EmptyState title="Nothing matches.">
            {scope === 'mine' && query.trim() === '' ? 'You haven’t uploaded anything yet.' : 'Try fewer words, or look in everyone’s files.'}
          </EmptyState>
        ) : (
          <div className="fgrid">
            {uploadCards}
            {shown.map((f) => (
              <FileCard key={f.id} file={f} />
            ))}
          </div>
        )}
      </>
    );
  }

  return (
    <>
      {head}
      {body}
      {dropTarget}
    </>
  );
}
