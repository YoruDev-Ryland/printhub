import { useState } from "react";
import { Dialog, ToggleGroup } from "radix-ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { FormError } from "./Field";
import { jobPhotoDownloadUrl, jobPhotoUrl } from "../lib/api";
import {
  timelapseDownloadUrl,
  timelapsePosterUrl,
  timelapseVideoUrl,
  useDeleteTimelapse,
} from "../lib/timelapses";

export interface PlayerTarget {
  jobId: string;
  fileName: string;
  /** The viewer may delete the video. */
  canDelete: boolean;
  /** The print has a timelapse video. Omitted = it has. */
  video?: boolean;
  /** The print has a photo taken as it ended. */
  photo?: boolean;
}

/**
 * A past print in a dialog: its timelapse, its photo, or both with a switch between them. Each comes with a
 * download link; the video also with Delete (for those allowed).
 */
export function TimelapsePlayer({
  target,
  onClose,
}: {
  target: PlayerTarget | null;
  onClose: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [wantsPhoto, setWantsPhoto] = useState(false);
  const remove = useDeleteTimelapse();
  const hasVideo = target ? target.video !== false : false;
  const hasPhoto = target?.photo === true;
  const showPhoto = hasPhoto && (!hasVideo || wantsPhoto);
  return (
    <Dialog.Root
      open={target !== null}
      onOpenChange={(open) => {
        if (open) return;
        setConfirm(false);
        setWantsPhoto(false);
        remove.reset();
        onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog dialog-player">
          {target && (
            <>
              <Dialog.Title
                className="dialog-title tl-title"
                title={target.fileName}
              >
                {target.fileName}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {showPhoto
                  ? "Photo taken as the print ended"
                  : "Timelapse video"}
              </Dialog.Description>
              {hasVideo && hasPhoto && (
                <ToggleGroup.Root
                  type="single"
                  className="seg seg-sm tl-switch"
                  aria-label="Show"
                  value={showPhoto ? "photo" : "video"}
                  onValueChange={(v) => {
                    if (v) setWantsPhoto(v === "photo");
                  }}
                >
                  <ToggleGroup.Item value="video" className="seg-item">
                    Timelapse
                  </ToggleGroup.Item>
                  <ToggleGroup.Item value="photo" className="seg-item">
                    Photo
                  </ToggleGroup.Item>
                </ToggleGroup.Root>
              )}
              {showPhoto ? (
                <img
                  className="tl-video tl-photo"
                  src={jobPhotoUrl(target.jobId)}
                  alt={`${target.fileName} as the print ended`}
                />
              ) : (
                <video
                  className="tl-video"
                  controls
                  preload="metadata"
                  src={timelapseVideoUrl(target.jobId)}
                  poster={timelapsePosterUrl(target.jobId)}
                />
              )}
              {remove.isError && !confirm && (
                <FormError>{remove.error.message}</FormError>
              )}
              <div className="dialog-acts">
                {target.canDelete && !showPhoto && (
                  <button
                    type="button"
                    className="btn btn-danger-quiet tl-delete"
                    disabled={remove.isPending}
                    onClick={() => setConfirm(true)}
                  >
                    Delete
                  </button>
                )}
                <a
                  className="btn"
                  href={
                    showPhoto
                      ? jobPhotoDownloadUrl(target.jobId)
                      : timelapseDownloadUrl(target.jobId)
                  }
                  download
                >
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
