import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { LyricPlayer, LyricLineMouseEvent, type LyricLine } from '@applemusic-like-lyrics/core';
import type { TTMLLyric } from '@applemusic-like-lyrics/lyric';
import { TTMLGenerator, toTTMLResult } from '@applemusic-like-lyrics/ttml';
import '@applemusic-like-lyrics/core/style.css';
import './AMLLReview.css';
import type { TrackProject } from '../types';
import { acceptedLyrics, fromProject, readTimedSource, toProject } from '../utils/amll';
import { download } from '../services/storage';

type Props = {
  track: TrackProject; media: RefObject<HTMLMediaElement | null>; locked: boolean;
  onApply: (lyrics: TrackProject['lyrics']) => Promise<void>;
};

function SyncedPlayer({ lines, media, offset }: Pick<Props, 'media'> & { lines: LyricLine[]; offset: number }) {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<LyricPlayer | null>(null);
  const [failed, setFailed] = useState(false);
  const [motion, setMotion] = useState(() => !matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [blur, setBlur] = useState(false);
  const [hide, setHide] = useState(false);
  useEffect(() => {
    const audio = media.current;
    if (!audio || !host.current) return;
    const p = new LyricPlayer();
    player.current = p;
    host.current.appendChild(p.getElement());
    p.setOptimizeOptions({
      normalizeSpaces: false, resetLineTimestamps: false, tryAdvanceStartTime: false,
      syncMainAndBackgroundLines: false, cleanUnintentionalOverlaps: false,
    });
    p.setAlignPosition(0.38);
    const time = () => Math.round((audio.currentTime - offset) * 1000);
    setFailed(false);
    try { p.setLyricLines(lines, time()); } catch {
      p.dispose(); p.getElement().remove(); player.current = null; setFailed(true);
      return;
    }
    const seek = () => { p.resetScroll(); p.setCurrentTime(time(), true); };
    const click = (e: Event) => {
      if (e instanceof LyricLineMouseEvent && audio.readyState) {
        audio.currentTime = Math.max(0, e.line.getLine().startTime / 1000 + offset);
      }
    };
    const resume = () => p.resume();
    const pause = () => p.pause();
    if (audio.paused) pause(); else resume();
    p.addEventListener('line-click', click);
    audio.addEventListener('seeking', seek);
    audio.addEventListener('seeked', seek);
    audio.addEventListener('playing', resume);
    audio.addEventListener('pause', pause);
    audio.addEventListener('waiting', pause);
    let last = performance.now(), frame = 0;
    const update = (now: number) => {
      p.setCurrentTime(time());
      p.update(Math.max(0, now - last));
      last = now;
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      audio.removeEventListener('seeking', seek);
      audio.removeEventListener('seeked', seek);
      audio.removeEventListener('playing', resume);
      audio.removeEventListener('pause', pause);
      audio.removeEventListener('waiting', pause);
      p.removeEventListener('line-click', click);
      p.dispose();
      p.getElement().remove();
      player.current = null;
    };
  }, [lines, media, offset]);
  useEffect(() => {
    const p = player.current;
    p?.setEnableSpring(motion); p?.setEnableScale(motion);
    p?.setEnableBlur(blur); p?.setHidePassedLines(hide);
  }, [lines, offset, blur, motion, hide]);
  return <>
    {failed && <p role="alert">歌詞的時間格式無法播放，請檢查每行和注音的起訖時間。</p>}
    <div className="amll-screen" hidden={failed} ref={host} aria-label="AMLL 同步歌詞" />
    <div className="amll-tools">
      <button aria-pressed={motion} onClick={() => setMotion(!motion)}>彈性縮放</button>
      <button aria-pressed={blur} onClick={() => setBlur(!blur)}>模糊其他行</button>
      <button aria-pressed={hide} onClick={() => setHide(!hide)}>隱藏已唱</button>
    </div>
  </>;
}

export default function AMLLReview({ track, media, locked, onApply }: Props) {
  const [source, setSource] = useState<(TTMLLyric & { file: File }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const lines = useMemo(() => source?.lines ?? fromProject(track.lyrics), [track.lyrics, source]);
  const run = async (action: () => void | Promise<void>) => {
    setBusy(true); setError(''); setMessage('');
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : '無法讀取歌詞。'); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    const rows = toProject(lines, track.duration, track.lyricOffset);
    if (!window.confirm('以 ' + rows.length + ' 行原文與翻譯取代本曲歌詞，並重設校稿狀態？逐字時間、注音、音譯和對唱樣式不會寫入專案或 MP4；每行會唱到下一行開頭。請保留來源檔。')) return;
    await onApply(rows);
    setSource(null);
    setMessage('已切回專案歌詞，請檢查上方影片預覽。');
  };
  return <div className="amll-review">
    <p className="caption">使用上方播放器，點歌詞跳轉。參考檔只在此處預覽，關閉或離開即清除。MP4 仍採用專案的逐行雙語版面。</p>
    <div className="amll-tools">
      <label className="file-button">載入參考檔<input type="file" accept={acceptedLyrics} disabled={busy} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = '';
        if (file) void run(async () => setSource({ ...await readTimedSource(file, track.duration), file }));
      }} /></label>
      {source && <button disabled={busy} onClick={() => { setSource(null); setMessage(''); setError(''); }}>回到專案歌詞</button>}
      {source && <button disabled={locked || busy} onClick={() => void run(apply)}>套用為逐行歌詞</button>}
      {!!lines.length && <button disabled={busy} onClick={() => void run(() => {
        // Avoid losing sidecars and alternate languages when the original already is TTML.
        if (source && /\.ttml$/i.test(source.file.name)) return download(source.file, source.file.name);
        const result = toTTMLResult(lines, source?.metadata ?? [], { translationLanguage: 'zh-Hant' });
        download(new Blob([TTMLGenerator.generate(result)], { type: 'application/ttml+xml' }), track.title + '.ttml');
      })}>下載 TTML（不含專案位移）</button>}
    </div>
    <p className="caption">TTML、逐字 LRC／ESLRC／LRC A2、SPL、YRC、明文 QRC、LYL／LYS／LQE · UTF-8</p>
    {error && <p role="alert" className="error">{error}</p>}
    {message && <p role="status">{message}</p>}
    <p className="caption">{source ? '參考檔：' + source.file.name : '專案歌詞'} · {lines.length} 行 · 套用曲目位移 {track.lyricOffset} 秒</p>
    {!!lines.length && <SyncedPlayer lines={lines} offset={track.lyricOffset} media={media} />}
  </div>;
}
