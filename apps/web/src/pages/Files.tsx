import { useEffect, useRef, useState } from 'react';
import type { FileSummary } from '@printhub/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { SlicedSwatches } from '../components/FilamentSwatches';
import { UploadIcon } from '../components/Icons';
import { UploadButton } from '../components/UploadButton';
import { UploadProgress } from '../components/Uploads';
import { fileThumbnailUrl } from '../lib/api';
import { NO_PRINTER_TO_UPLOAD, fileTotals, formatDuration, formatWeight, useCanUpload, useDeleteFile, useFiles, usedFilaments } from '../lib/files';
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

function FileCard({ file }: { file: FileSummary }) {
  const { openStartPrint } = useStartPrint();
  const del = useDeleteFile();
  const [confirming, setConfirming] = useState(false);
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
        </div>
        {del.error && <FormError>{del.error.message}</FormError>}
        <div className="fcard-foot">
          <span className="fcard-date">{uploadedOn(file.createdAt)}</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setConfirming(true)}
            disabled={del.isPending}
            aria-busy={del.isPending}
          >
            {del.isPending ? 'Deleting…' : 'Delete'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => openStartPrint(file.id)}>
            Print…
          </button>
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Delete ${file.name}?`}
        description="It is removed from Printhub for good. Prints already running keep going."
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

export function Files() {
  const files = useFiles();
  const { uploads, start } = useUploads();
  const canUpload = useCanUpload();
  const dragging = useFileDrop(start, canUpload);

  const head = (
    <div className="page-head files-head">
      <div>
        <h1 className="page-title">Files</h1>
        <p className="page-lede">Sliced files you uploaded. Only you can see and print them.</p>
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
      <div className="fgrid">
        {uploadCards}
        {files.data.map((f) => (
          <FileCard key={f.id} file={f} />
        ))}
      </div>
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
