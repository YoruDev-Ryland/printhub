import { useState } from 'react';
import { Dialog } from 'radix-ui';
import { ConfirmDialog } from './ConfirmDialog';
import { FormError } from './Field';
import { timelapseDownloadUrl, timelapsePosterUrl, timelapseVideoUrl, useDeleteTimelapse } from '../lib/timelapses';

export interface PlayerTarget {
  jobId: string;
  fileName: string;
  /** The viewer may delete the video. */
  canDelete: boolean;
}

/** A finished timelapse in a dialog: the video, a download link and (for those allowed) Delete. */
export function TimelapsePlayer({ target, onClose }: { target: PlayerTarget | null; onClose: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const remove = useDeleteTimelapse();
  return (
    <Dialog.Root
      open={target !== null}
      onOpenChange={(open) => {
        if (open) return;
        setConfirm(false);
        remove.reset();
        onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog dialog-player">
          {target && (
            <>
              <Dialog.Title className="dialog-title tl-title" title={target.fileName}>
                {target.fileName}
              </Dialog.Title>
              <Dialog.Description className="sr-only">Timelapse video</Dialog.Description>
              <video
                className="tl-video"
                controls
                preload="metadata"
                src={timelapseVideoUrl(target.jobId)}
                poster={timelapsePosterUrl(target.jobId)}
              />
              {remove.isError && !confirm && <FormError>{remove.error.message}</FormError>}
              <div className="dialog-acts">
                {target.canDelete && (
                  <button type="button" className="btn btn-danger-quiet tl-delete" disabled={remove.isPending} onClick={() => setConfirm(true)}>
                    Delete
                  </button>
                )}
                <a className="btn" href={timelapseDownloadUrl(target.jobId)} download>
                  Download
                </a>
                <Dialog.Close className="btn btn-primary">Close</Dialog.Close>
              </div>
              <ConfirmDialog
                open={confirm}
                onOpenChange={setConfirm}
                title="Delete this timelapse?"
                description="The video is removed for everyone."
                confirmLabel="Delete"
                onConfirm={() =>
                  remove.mutate(target.jobId, {
                    onSuccess: onClose,
                  })
                }
              />
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
