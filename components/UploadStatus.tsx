import React, { useSyncExternalStore } from 'react';
import type { TrackProject } from '../types';
import { activeUpload, subscribeUpload } from '../services/youtube';

function useTransfer(t: TrackProject) {
  const live = useSyncExternalStore(subscribeUpload, () => {
    const transfer = activeUpload();
    return transfer?.trackId === t.id ? transfer : undefined;
  });
  const percent = live ? live.sent / live.total * 97 : t.uploadProgress;
  return { live, percent };
}
export function LiveUploadPercent({ track }: { track: TrackProject }) {
  return <>{Math.round(useTransfer(track).percent)}</>;
}
export function UploadStatus({ track }: { track: TrackProject }) {
  const { live, percent } = useTransfer(track);
  return <>
    <label>Upload · {Math.round(percent)}%<progress max="100" value={percent}/></label>
    {live && <p className="caption">{live.stage} · {(live.sent / 1e6).toFixed(1)} / {(live.total / 1e6).toFixed(1)} MB
      {live.mbps !== undefined && <> · 本次平均約 {live.mbps.toFixed(1)} Mbps</>}</p>}
    {track.youtubeId && track.publish === 'running' && track.thumbnailKey && <p className="caption">YouTube 已收到影片，正在設定縮圖。</p>}
  </>;
}
