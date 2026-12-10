import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import { can, type FileSummary, type SlicedFileMeta, type SlicedFilament, type StorageView } from '@printhub/shared';
import { ApiError, OFFLINE_MESSAGE, SERVER_ERROR_MESSAGE, apiError, endpoints, parseBody } from './api';
import { queryKeys } from './session';

/** What the file picker offers. The server decides what it accepts; this is only the picker's hint. */
export const UPLOAD_ACCEPT = '.gcode,.gco,.g,.3mf';

export function useFiles(): UseQueryResult<FileSummary[], ApiError> {
  return useQuery({ queryKey: queryKeys.files, queryFn: endpoints.files });
}

/** How much room uploads take. Keyed under the files, so an upload or a delete refreshes it too. */
export function useStorage(): UseQueryResult<StorageView, ApiError> {
  return useQuery({ queryKey: [...queryKeys.files, 'storage'], queryFn: endpoints.storage });
}

/** "640 KB", "1.2 GB": three significant digits at most, in binary units like a file manager shows. */
export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export const FILE_SORTS = [
  { id: 'newest', label: 'Newest first' },
  { id: 'name', label: 'Name' },
  { id: 'printed', label: 'Most printed' },
  { id: 'recent', label: 'Printed most recently' },
  { id: 'largest', label: 'Largest first' },
] as const;
export type FileSort = (typeof FILE_SORTS)[number]['id'];
export type FileScope = 'everyone' | 'mine';

/** The files to show: narrowed to mine and to the words typed (every word must be in the name or the uploader), then sorted. */
export function arrangeFiles(files: FileSummary[], opts: { query: string; scope: FileScope; sort: FileSort }): FileSummary[] {
  const words = opts.query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = files.filter((f) => {
    if (opts.scope === 'mine' && f.mine === false) return false;
    const hay = `${f.name} ${f.owner?.username ?? ''} ${f.meta.printerModel ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const newest = (a: FileSummary, b: FileSummary) => b.createdAt - a.createdAt;
  const by: Record<FileSort, (a: FileSummary, b: FileSummary) => number> = {
    newest,
    name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || newest(a, b),
    printed: (a, b) => (b.printCount ?? 0) - (a.printCount ?? 0) || newest(a, b),
    recent: (a, b) => (b.lastPrintedAt ?? 0) - (a.lastPrintedAt ?? 0) || newest(a, b),
    largest: (a, b) => b.sizeBytes - a.sizeBytes || newest(a, b),
  };
  return [...shown].sort(by[opts.sort]);
}

/** Uploading needs print on at least one printer (the server refuses it otherwise). False until the printers load. */
export function useCanUpload(): boolean {
  const printers = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers });
  return printers.data?.some((p) => can(p.grant, 'print')) ?? false;
}

export const NO_PRINTER_TO_UPLOAD = 'You need permission to print on at least one printer to upload files.';

/**
 * XHR upload with progress (fetch has no upload progress). Resolves with the stored file; rejects with
 * an `ApiError` carrying the server's message, like `api()` does, or an `AbortError` when `signal` aborts.
 */
export function uploadFile(file: File, onProgress: (pct: number) => void, signal?: AbortSignal): Promise<FileSummary> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => signal?.removeEventListener('abort', onAbort);

    xhr.open('POST', '/api/files');
    let lastPct = -1;
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || e.total <= 0) return;
      const pct = Math.min(100, Math.floor((e.loaded / e.total) * 100));
      // Progress events come far more often than the whole percent changes: only report changes.
      if (pct === lastPct) return;
      lastPct = pct;
      onProgress(pct);
    };
    xhr.onload = () => {
      done();
      const data = parseBody(xhr.responseText);
      if (xhr.status < 200 || xhr.status >= 300) reject(apiError(xhr.status, data));
      // A 2xx that isn't a file (an empty body, a proxy's HTML page) is a failure, not a file to show.
      else if (isFileSummary(data)) resolve(data);
      else reject(new ApiError(SERVER_ERROR_MESSAGE, xhr.status, data));
    };
    xhr.onerror = () => {
      done();
      reject(new ApiError(OFFLINE_MESSAGE, 0));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };
    const body = new FormData();
    body.append('file', file);
    xhr.send(body);
  });
}

const isFileSummary = (d: unknown): d is FileSummary =>
  typeof d === 'object' && d !== null && typeof (d as { id?: unknown }).id === 'string';

export function useDeleteFile(): UseMutationResult<void, ApiError, string> {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: async (fileId) => {
      await endpoints.deleteFile(fileId);
    },
    onSuccess: (_, fileId) => {
      queryClient.setQueryData<FileSummary[]>(queryKeys.files, (old) => old?.filter((f) => f.id !== fileId));
      void queryClient.invalidateQueries({ queryKey: queryKeys.files });
    },
  });
}

/** A file's name without the ending that says what it is: the part a rename changes. */
export function fileStem(name: string): string {
  return name.replace(/(\.gcode\.3mf|\.gcode|\.gco|\.g|\.3mf)$/i, '');
}

export function useRenameFile(): UseMutationResult<FileSummary, ApiError, { fileId: string; name: string }> {
  const queryClient = useQueryClient();
  return useMutation<FileSummary, ApiError, { fileId: string; name: string }>({
    mutationFn: ({ fileId, name }) => endpoints.renameFile(fileId, name),
    onSuccess: (file) => {
      queryClient.setQueryData<FileSummary[]>(queryKeys.files, (old) => old?.map((f) => (f.id === file.id ? { ...f, name: file.name } : f)));
    },
  });
}

/** "1 h 2 min", "2 h", "45 min", "<1 min"; "—" when unknown. */
export function formatDuration(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return '—';
  if (s < 60) return '<1 min';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** "24.6 g", "120 g"; "—" when unknown. */
export function formatWeight(g: number | null): string {
  return g === null ? '—' : `${Number(g.toFixed(1))} g`;
}

/** Print time and filament weight of the whole file: the sum over its plates, or null if any plate doesn't say. */
export function fileTotals(meta: SlicedFileMeta): { seconds: number | null; grams: number | null } {
  const sum = (vals: (number | null)[]) => (vals.every((v) => v !== null) ? vals.reduce<number>((a, v) => a + v!, 0) : null);
  return { seconds: sum(meta.plates.map((p) => p.estimatedS)), grams: sum(meta.plates.map((p) => p.weightG)) };
}

/** The filaments any plate uses, once each, in project (slicer) order. */
export function usedFilaments(meta: SlicedFileMeta): SlicedFilament[] {
  const byId = new Map<number, SlicedFilament>();
  for (const plate of meta.plates) for (const f of plate.filaments) if (!byId.has(f.id)) byId.set(f.id, f);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}
