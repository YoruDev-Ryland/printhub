import { useMatch } from 'react-router';
import type { Upload } from '../lib/uploads';
import { useUploads } from '../lib/uploads';
import { FormError } from './Field';
import { LayerBar } from './LayerBar';

/** One upload: name, layer-tick progress and Cancel; or, once it failed, the server's message and Dismiss. */
export function UploadProgress({ upload }: { upload: Upload }) {
  const { cancel, dismiss } = useUploads();
  const { name, pct, error } = upload;
  return (
    <div className="up">
      <div className="up-head">
        <span className="up-name mono" title={name}>
          {name}
        </span>
        {!error && <span className="up-pct num">{pct >= 100 ? 'Checking…' : `${pct}%`}</span>}
      </div>
      {error ? <FormError>{error}</FormError> : <LayerBar pct={pct} label={`Uploading ${name}`} />}
      <div className="up-acts">
        {error ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => dismiss(upload.key)}>
            Dismiss
          </button>
        ) : (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => cancel(upload.key)}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

/** Uploads started away from the Files page ("Upload & print") show here; on the Files page they are cards. */
export function UploadTray() {
  const { uploads } = useUploads();
  const onFiles = useMatch('/files');
  if (onFiles || uploads.length === 0) return null;
  return (
    <section className="uptray" aria-label="Uploads">
      {uploads.map((u) => (
        <UploadProgress key={u.key} upload={u} />
      ))}
    </section>
  );
}
