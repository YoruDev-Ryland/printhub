/**
 * A minimal XMLHttpRequest for jsdom tests of uploads (fetch has no upload progress, so the app uses XHR).
 * Install with `vi.stubGlobal('XMLHttpRequest', FakeXhr)`. Tests drive it with `progress()`, `respond()`,
 * `fail()`; `abort()` is what the app calls.
 */
export class FakeXhr {
  static instances: FakeXhr[] = [];
  static latest(): FakeXhr {
    const x = FakeXhr.instances.at(-1);
    if (!x) throw new Error('no XMLHttpRequest was opened');
    return x;
  }
  static reset() {
    FakeXhr.instances = [];
  }

  method = '';
  url = '';
  body: unknown = null;
  status = 0;
  responseText = '';
  aborted = false;
  withCredentials = false;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader() {}
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }
  respond(status: number, body?: unknown) {
    this.status = status;
    this.responseText = body === undefined ? '' : JSON.stringify(body);
    this.onload?.();
  }
  /** Answers with a raw body, e.g. an HTML error page from a proxy. */
  respondRaw(status: number, text: string) {
    this.status = status;
    this.responseText = text;
    this.onload?.();
  }
  fail() {
    this.onerror?.();
  }
}
