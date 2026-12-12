import { defaultVisual, emptyLibrary, type Library, type SongMetadata } from '../types';
let dbPromise: Promise<IDBDatabase> | undefined;
function database() {
  return dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('eme-shoulder', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('state'); req.result.createObjectStore('media'); };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
async function operation<T>(store: string, mode: IDBTransactionMode, action: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode); const req = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result as T); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'));
  });
}
export const putMedia = (key: string, blob: Blob) => operation<void>('media', 'readwrite', s => s.put(blob, key));
// An IndexedDB File can still refer to its OPFS backing file. Persist ownership
// instead of copying a large MP4 into memory or deleting its bytes after export.
type RenderFile = { kind: 'render-opfs-v1'; name: string };
type Media = Blob | RenderFile;
const readMedia = (key: string) => operation<Media | undefined>('media', 'readonly', s => s.get(key));
const isRenderFile = (value: Media | undefined): value is RenderFile =>
  !!value && !(value instanceof Blob) && value.kind === 'render-opfs-v1' && /^render-[\w-]+\.mp4$/.test(value.name);
const missingFile = (error: unknown) => error instanceof DOMException && error.name === 'NotFoundError';

export async function commitRenderedFile(key: string, file: FileSystemFileHandle) {
  const ref: RenderFile = { kind: 'render-opfs-v1', name: file.name };
  if (!isRenderFile(ref) || !(await file.getFile()).size) throw new Error('匯出的 MP4 無效。');
  await operation('media', 'readwrite', s => s.add(ref, key));
}
export async function getMedia(key: string): Promise<Blob | undefined> {
  const media = await readMedia(key);
  if (media instanceof Blob) return media; // Existing projects and non-OPFS browsers.
  if (!isRenderFile(media)) return undefined;
  try {
    const root = await navigator.storage.getDirectory();
    return await (await root.getFileHandle(media.name)).getFile();
  } catch (error) { if (missingFile(error)) return undefined; throw error; }
}
export async function deleteMedia(key: string) {
  const media = await readMedia(key);
  if (isRenderFile(media)) {
    try { await (await navigator.storage.getDirectory()).removeEntry(media.name); }
    catch (error) { if (!missingFile(error)) throw error; }
  }
  await operation<void>('media', 'readwrite', s => s.delete(key));
}
export const saveLibrary = (data: Library) => operation<void>('state', 'readwrite', s => s.put(data, 'library'));
export async function loadLibrary(): Promise<Library> {
  const library = await operation<Library | undefined>('state', 'readonly', s => s.get('library')) ?? emptyLibrary();
  library.renderJobs ??= [];
  for (const album of library.albums) album.visual.fps = 60;
  for (const t of [...library.albums.flatMap(a => a.tracks), ...library.mv]) {
    if (t.render === 'running') { t.render = 'pending'; t.renderProgress = 0; t.error = undefined; t.errorStage = undefined; }
    if (t.publish === 'running') { t.publish = 'pending'; t.error = undefined; t.errorStage = undefined; }
    if (t.threads?.analysis === 'running') { t.threads.analysis = 'cancelled'; t.threads.error = '分析已中斷，可重新尋找片段。'; }
    if (t.threads?.render === 'running') { t.threads.render = 'pending'; t.threads.renderProgress = 0; t.threads.error = undefined; }
    if (t.render !== 'idle' && !library.renderJobs.some(j => j.trackId === t.id && j.kind !== 'THREADS_CLIP')) {
      const album = library.albums.find(a => a.tracks.some(x => x.id === t.id));
      library.renderJobs.push({ id: crypto.randomUUID(), trackId: t.id, kind: t.kind === 'mv' ? 'MV_MASTER' : 'ALBUM_MASTER', enqueuedAt: t.approvedAt ?? 0, state: t.render, progress: t.renderProgress, snapshot: t.render === 'completed' ? undefined : structuredClone(t), album: { id: album?.id ?? t.id, artworkKey: album?.artworkKey ?? t.artworkKey, visual: album?.visual ?? defaultVisual }, outputKey: t.outputKey, error: t.errorStage === 'render' ? t.error : undefined });
    }
  }
  for (const job of library.renderJobs) if (job.state === 'running') { job.state = 'pending'; job.progress = 0; job.error = undefined; }
  // Never skip an interrupted job and immediately start its successors.
  // Keep original FIFO timestamps and resumable-upload URLs intact.
  if (library.renderJobs.some(j => j.state === 'pending') || [...library.albums.flatMap(a => a.tracks), ...library.mv].some(t => t.publish === 'pending')) library.queuePaused = true;
  return library;
}
export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = safeFilename(name); a.style.display = 'none'; document.body.appendChild(a);
  try { a.click(); } finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
}
export const safeFilename = (name: string) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 180) || 'EMBRASEA.mp4';
export const threadsFilename = (track: Pick<SongMetadata, 'artist' | 'title'>) => safeFilename(`${track.artist} - ${track.title} - EMBRASEA Threads Clip.mp4`);
