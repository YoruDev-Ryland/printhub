import { useState } from 'react';
import { Dialog } from 'radix-ui';
import type { FileSummary } from '@printhub/shared';
import { fileThumbnailUrl } from '../lib/api';
import { fileTotals, formatDuration, formatWeight, useFiles } from '../lib/files';
import { useStartPrint } from '../lib/start-print';
import { useUploads } from '../lib/uploads';
import { FormError } from './Field';
import { UploadIcon } from './Icons';
import { UploadButton } from './UploadButton';

/** The first plate's preview, small; the layer ticks when there is none. */
function PickThumb({ file }: { file: FileSummary }) {
  const plate = file.meta.plates[0]!;
  const [broken, setBroken] = useState(false);
  return (
    <span className="pick-thumb" aria-hidden="true">
      {plate.thumbnail && !broken ? (
        <img src={fileThumbnailUrl(file.id, plate.index)} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        <span className="ticks" />
      )}
    </span>
  );
}

function FileRow({ file, onPick }: { file: FileSummary; onPick: () => void }) {
  const { seconds, grams } = fileTotals(file.meta);
  const plates = file.meta.plates.length;
  return (
    <li>
      <button type="button" className="pick-row" onClick={onPick}>
        <PickThumb file={file} />
        <span className="pick-id">
          <span className="pick-name">{file.name}</span>
          <span className="pick-meta num">
            {[formatDuration(seconds), formatWeight(grams), file.meta.printerModel ?? 'Unknown printer', plates > 1 ? `${plates} plates` : null]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </button>
    </li>
  );
}

/**
 * "Print a file…" on a printer's page: one of my files, or a new upload, then the start-print dialog with this
 * printer chosen. An upload continues in the tray and opens the dialog when it is done.
 */
export function FilePickerDialog({
  open,
  onOpenChange,
  printerId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  printerId: string;
}) {
  const files = useFiles();
  const { start } = useUploads();
  const { openStartPrint } = useStartPrint();

  const pick = (fileId: string) => {
    onOpenChange(false);
    openStartPrint(fileId, printerId);
  };

  let body;
  if (files.isPending) {
    body = (
      <div className="skeleton-stack" aria-busy="true" aria-label="Loading files">
        <span className="skeleton" />
        <span className="skeleton" />
        <span className="skeleton skeleton-short" />
      </div>
    );
  } else if (files.isError) {
    body = (
      <div className="load-error">
        <FormError>{files.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void files.refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (files.data.length === 0) {
    body = <p className="pick-empty">No files yet. Upload a .gcode or .gcode.3mf sliced in Bambu Studio or OrcaSlicer.</p>;
  } else {
    body = (
      <ul className="pick-list" aria-label="My files">
        {files.data.map((f) => (
          <FileRow key={f.id} file={f} onPick={() => pick(f.id)} />
        ))}
      </ul>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog dialog-wide">
          <Dialog.Title className="dialog-title">Print a file</Dialog.Title>
          <Dialog.Description className="dialog-text">Pick one of your files, or upload a new one.</Dialog.Description>
          <div className="dialog-body">{body}</div>
          <div className="dialog-acts dialog-acts-split">
            <UploadButton
              label="Upload a file"
              className="btn"
              onFiles={(picked) => {
                start(picked.slice(0, 1), { printerId });
                onOpenChange(false);
              }}
            >
              <UploadIcon />
              Upload a file
            </UploadButton>
            <Dialog.Close className="btn btn-ghost" type="button">
              Cancel
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
