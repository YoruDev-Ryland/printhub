/** True when `el` is focused and holds `text`, fully selected: the legacy copy has something to copy. */
function selectedAll(el: HTMLInputElement | HTMLTextAreaElement, text: string): boolean {
  return (
    document.activeElement === el && el.value === text && el.selectionStart === 0 && el.selectionEnd === text.length
  );
}

/**
 * Copy text. Uses the Clipboard API where it exists (secure contexts only); on plain-HTTP hubs (the usual
 * http://<host>.ts.net:8080) it falls back to selecting text and `execCommand('copy')`.
 *
 * The fallback selects `input` when given. Otherwise it puts a throwaway textarea inside `container`, which
 * must be inside any open modal: a Radix dialog's focus trap pulls focus back from anything outside it, and
 * then nothing is selected. `execCommand` can return true without copying anything, so success is only
 * reported when the text really was focused and fully selected at copy time.
 */
export async function copyText(
  text: string,
  target: { input?: HTMLInputElement | null; container?: HTMLElement | null } = {},
): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  let temp: HTMLTextAreaElement | null = null;
  let el: HTMLInputElement | HTMLTextAreaElement | null = target.input ?? null;
  if (!el) {
    const host = target.container ?? document.body;
    temp = document.createElement('textarea');
    temp.value = text;
    temp.setAttribute('readonly', '');
    temp.setAttribute('aria-hidden', 'true');
    temp.tabIndex = -1;
    temp.className = 'copy-scratch';
    host.appendChild(temp);
    el = temp;
  }
  try {
    el.focus();
    el.select();
    if (!selectedAll(el, text)) return false;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    temp?.remove();
  }
}
