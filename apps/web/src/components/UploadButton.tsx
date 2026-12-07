import { useRef, type ReactNode } from 'react';
import { UPLOAD_ACCEPT } from '../lib/files';

/**
 * A real button that opens the file picker (so keyboard users can upload too). The picker only hints at
 * sliced files; anything picked still goes to the server, which says what's wrong with it.
 * `label` names the hidden input and, when given, the button.
 */
export function UploadButton({
  label,
  className = 'btn',
  multiple = false,
  ariaLabel,
  onFiles,
  children,
}: {
  label: string;
  className?: string;
  multiple?: boolean;
  /** For buttons whose visible text can hide (the top bar on phones). */
  ariaLabel?: string;
  onFiles: (files: File[]) => void;
  children: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className={className} aria-label={ariaLabel} onClick={() => input.current?.click()}>
        {children}
      </button>
      <input
        ref={input}
        type="file"
        hidden
        tabIndex={-1}
        accept={UPLOAD_ACCEPT}
        multiple={multiple}
        aria-label={label}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          // Reset, so picking the same file again (after an error) still fires a change.
          e.target.value = '';
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}
