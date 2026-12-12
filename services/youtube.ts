import type { TrackProject } from '../types';
import { videoTitle, videoDescription, validatePublishing } from '../utils/publishing';
import { checkAbort } from './cancellation';
export async function api<T = any>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-EME-Request': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text(); let data: any;
  try { data = JSON.parse(text); } catch {
    if (response.status >= 500) throw new Error(`上傳 API 伺服器啟動或執行失敗（HTTP ${response.status}）。請查看 Vercel 的 Runtime Logs，修正後重新部署。`);
    throw new Error(`上傳 API 未回傳有效資料（HTTP ${response.status}）。請確認部署包含 /api 函式；本機請使用 npm run dev。`);
  }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : '';
    if (!message || /https?:|bearer|token|upload_id/i.test(message)) throw new Error(`Request failed (${response.status})`);
    throw new Error(message);
  }
  return data;
}

// Only acknowledged offsets belong in IndexedDB. Browser progress is a live
// estimate: do not clone/save the whole project on each progress event.
interface Transfer { trackId: string; sent: number; total: number; mbps?: number; stage: string }
let transfer: Transfer | undefined;
const listeners = new Set<() => void>();
export function subscribeUpload(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }
export const activeUpload = () => transfer;
function report(value?: Transfer) { transfer = value; listeners.forEach(fn => fn()); }

function wait(ms: number, signal: AbortSignal) {
  checkAbort(signal);
  if (ms > 2_147_483_647) throw new Error('YouTube 要求稍後再試。');
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('已取消', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
function retryDelay(value?: string | null) {
  if (!value) return 0;
  return /^\d+$/.test(value) ? Number(value) * 1000 : Math.max(0, Date.parse(value) - Date.now()) || 0;
}
function sessionUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('YouTube 續傳網址無效。'); }
  if (u.origin !== 'https://www.googleapis.com' || u.username || u.password ||
      u.pathname !== '/upload/youtube/v3/videos' || !u.searchParams.get('upload_id')) throw new Error('YouTube 續傳網址無效。');
  return u.href;
}

// YouTube recommends one continuous PUT. Resume from the first byte the
// server has not confirmed; sending a Blob avoids a full JS buffer copy.
function sendVideo(trackId: string, url: string, video: Blob, offset: number, token: string, signal: AbortSignal) {
  checkAbort(signal);
  return new Promise<XMLHttpRequest>((resolve, reject) => {
    const xhr = new XMLHttpRequest(), total = video.size;
    // An overall timeout would cut off legitimate long uploads. Reset
    // an inactivity timer when bytes move and probe after a stalled PUT.
    let stalled = false, timer: ReturnType<typeof setTimeout>;
    const abort = () => xhr.abort();
    const watch = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; abort(); }, ms);
    };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const started = performance.now();
    let last = started;
    xhr.upload.onprogress = e => {
      const now = performance.now(), sent = offset + e.loaded;
      if (sent < total && now - last < 500) return;
      watch(sent < total ? 120_000 : 300_000);
      last = now;
      report({ trackId, sent, total, stage: sent < total ? '傳送中' : '等待 YouTube 確認',
        mbps: now - started >= 500 ? e.loaded * 8 / (now - started) / 1000 : undefined });
    };
    xhr.onload = xhr.onerror = xhr.ontimeout = () => resolve(xhr);
    xhr.onabort = () => stalled ? resolve(xhr) : reject(new DOMException('已取消', 'AbortError'));
    xhr.onloadend = cleanup;
    xhr.open('PUT', url);
    xhr.responseType = 'json';
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'video/mp4');
    xhr.setRequestHeader('Content-Range', `bytes ${offset}-${total - 1}/${total}`);
    signal.addEventListener('abort', abort, { once: true });
    report({ trackId, sent: offset, total, stage: '傳送中' });
    watch(120_000);
    try { xhr.send(offset ? video.slice(offset) : video); }
    catch { cleanup(); reject(new Error('無法開始傳送影片。')); }
  });
}

type Status = { bytes: number; id?: string; expired?: boolean; retryAfter?: string };
const unconfirmed = '尚未確認 YouTube 上傳結果。請重試以查詢原工作，勿另建上傳。';
async function uploadVideo(t: TrackProject, video: Blob, update: (patch: Partial<TrackProject>) => Promise<void>,
  signal: AbortSignal, token: (refresh?: boolean) => Promise<string>) {
  const total = video.size;
  let offset = 0, failures = 0, refreshed = false;
  const stage = (label: string) => report({ trackId: t.id, sent: offset, total, stage: label });
  stage('準備上傳');
  checkAbort(signal);
  const url = sessionUrl(t.uploadUrl || (await api('/api/youtube?action=session', {
    title: videoTitle(t), description: videoDescription(t), privacy: t.privacy, size: total
  }, signal)).url);
  if (!t.uploadUrl) await update({ uploadUrl: url, uploadedBytes: 0, uploadProgress: 0 });

  const status = async (): Promise<Status> => {
    stage('查詢 YouTube 續傳位置');
    checkAbort(signal);
    let s: Status;
    try { s = await api<Status>('/api/youtube?action=status', { url, size: total }, signal); }
    catch (error) {
      checkAbort(signal);
      if (!(error instanceof TypeError)) throw error;
      // One more status check after a transient network failure; no data
      // is sent until YouTube confirms the offset or the final video ID.
      await wait(2000, signal);
      s = await api<Status>('/api/youtube?action=status', { url, size: total }, signal);
    }
    if (s.expired) {
      await update({ uploadExpired: true });
      throw new Error('續傳連結已失效。請先到 YouTube Studio 確認沒有重複影片，再決定是否重新上傳。');
    }
    return s;
  };
  const accept = async (s: Status) => {
    if (typeof s.id === 'string' && s.id.trim()) return s.id;
    if (!Number.isSafeInteger(s.bytes) || s.bytes < offset || s.bytes >= total) throw new Error(unconfirmed);
    offset = s.bytes;
    if (offset || t.uploadedBytes) await update({ uploadedBytes: offset, uploadProgress: offset / total * 97 });
    const delay = retryDelay(s.retryAfter);
    if (delay) { stage('等待 YouTube 允許續傳'); await wait(delay, signal); }
  };

  // Never open another session on a dropped final response. Even manual
  // retries and a resumed queue must first check the saved session.
  if (t.uploadUrl) {
    const id = await accept(await status());
    if (id) return id;
  }
  while (true) {
    checkAbort(signal);
    const r = await sendVideo(t.id, url, video, offset, await token(), signal);
    const ok = r.status >= 200 && r.status < 300;
    if (ok && typeof r.response?.id === 'string' && r.response.id.trim()) return r.response.id as string;
    if (r.status === 401 && !refreshed) { refreshed = true; await token(true); }
    else if (r.status !== 308 && r.status !== 0 && r.status !== 408 && r.status !== 429 && !ok && r.status < 500) {
      throw new Error(`YouTube 拒絕上傳（HTTP ${r.status}）。` + (r.status === 401 ? '請重新授權。' : ''));
    }
    const before = offset;
    const match = r.status === 308 && r.getResponseHeader('Range')?.match(/^bytes=0-(\d+)$/i);
    const delay = retryDelay(r.getResponseHeader('Retry-After'));
    if (delay || (r.status !== 308 && r.status !== 401 && !ok)) {
      stage('等待重連');
      await wait(Math.max(delay, 1000 * 2 ** failures), signal);
    }
    // CORS can hide Range. A missing browser header is NOT proof of zero bytes.
    const id = await accept(match ? { bytes: Number(match[1]) + 1 } : await status());
    if (id) return id;
    if (ok) throw new Error(unconfirmed);
    if (offset > before) failures = 0;
    else {
      if (++failures > 4) throw new Error(unconfirmed);
      if (r.status === 308 && !delay) {
        stage('等待重連');
        await wait(1000 * 2 ** (failures - 1), signal);
      }
    }
  }
}

export async function publishTrack(t: TrackProject, video: Blob, thumbnail: Blob | undefined, update: (patch: Partial<TrackProject>) => Promise<void>, signal: AbortSignal) {
  const issues = validatePublishing(t); if (issues.length) throw new Error(issues.join('；'));
  let cachedToken: string | undefined, tokenUntil = 0;
  const token = async (refresh = false) => {
    checkAbort(signal);
    if (refresh || !cachedToken || Date.now() >= tokenUntil) {
      cachedToken = (await api('/api/auth?action=token', {}, signal)).accessToken;
      if (!cachedToken) throw new Error('請重新授權 YouTube。');
      tokenUntil = Date.now() + 5 * 60000;
    }
    checkAbort(signal); return cachedToken;
  };
  let youtubeId = t.youtubeId;
  if (!youtubeId) {
    try { youtubeId = await uploadVideo(t, video, update, signal, token); }
    finally { report(); }
  }
  await update({ youtubeId, uploadedBytes: video.size, uploadProgress: 98, uploadUrl: undefined, uploadExpired: undefined });
  checkAbort(signal);
  if (thumbnail) {
    const send = async (refresh = false) => fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(youtubeId)}`, {
      method: 'POST', headers: { Authorization: `Bearer ${await token(refresh)}`, 'Content-Type': 'image/jpeg' }, body: thumbnail, signal
    });
    let r = await send();
    if (r.status === 401) r = await send(true);
    if (!r.ok) throw new Error(`影片已上傳，縮圖設定失敗 (${r.status})。重試只會設定縮圖。`);
  }
  checkAbort(signal);
  await update({ publish: 'completed', uploadProgress: 100, error: undefined, errorStage: undefined });
}
