import {
  parseLqe, parseLrcLike, parseLyl, parseLys, parseQrc, parseYrc,
  type TTMLLyric,
} from '@applemusic-like-lyrics/lyric';
import { TTMLParser, toAmllLyrics } from '@applemusic-like-lyrics/ttml';
import type { LyricLine as NativeLine } from '@applemusic-like-lyrics/core';
import type { LyricLine } from '../types';
import { id, normalizeLines, validateLyrics } from './parsers';

export const acceptedLyrics = '.ttml,.lrc,.elrc,.eslrc,.lrca2,.spl,.yrc,.qrc,.lyl,.lys,.lqe';
export const lineText = (line: NativeLine) => line.words.map(w => w.word).join('');
export function fromProject(lines: LyricLine[]): NativeLine[] {
  return lines.map(l => {
    const startTime = Math.round(l.startTime * 1000), endTime = Math.round(l.endTime * 1000);
    return {
      startTime, endTime, words: [{ word: l.original, startTime, endTime }],
      translatedLyric: l.translation, romanLyric: '', isBG: false, isDuet: false,
    };
  });
}

// Keep the ordinary project importer independent. AMLL deliberately returns
// same-time LRC translations as separate rows; group them before playback.
function parseTimedLrc(text: string, duration: number): TTMLLyric {
  const { lines, metadata } = parseLrcLike(text);
  const offset = Number(text.match(/^\[offset:([+-]?\d+)\]/mi)?.[1] ?? 0);
  const shift = (t: number) => Math.max(0, t + offset);
  const pairs = new Map<number, NativeLine>();
  const result: NativeLine[] = [];
  for (const l of lines) {
    const startTime = shift(l.startTime);
    // AMLL's LRC parser uses 999:59.999 for an open final cue.
    const end = (t: number) => t === 59_999_999 ? Math.round(duration * 1000) || startTime + 5000 : shift(t);
    const first = !l.isBG && !l.isDuet && pairs.get(startTime);
    if (first && l.words.length <= 1) {
      first.translatedLyric = [first.translatedLyric, lineText(l)].filter(Boolean).join('\n');
      continue;
    }
    const line = { ...l, startTime, endTime: end(l.endTime),
      words: l.words.map(w => ({ ...w, startTime: shift(w.startTime), endTime: end(w.endTime) })) };
    if (!l.isBG && !l.isDuet) pairs.set(startTime, line);
    result.push(line);
  }
  return { lines: result, metadata: metadata.filter(([k]) => k.toLowerCase() !== 'offset') };
}

export async function readTimedSource(file: File, duration: number): Promise<TTMLLyric> {
  if (file.size > 1024 * 1024) throw new Error('校對歌詞檔上限為 1 MiB。');
  const text = (await file.text()).replace(/^\uFEFF/, '').replace(/\r/g, '');
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (!ext || !acceptedLyrics.split(',').includes('.' + ext)) throw new Error('請選擇支援的文字歌詞檔。');
  if (!text.trim() || text.includes('\0') || /<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('請使用 UTF-8 純文字，不含 DTD 或外部實體。');
  const parsers = { yrc: parseYrc, qrc: parseQrc, lyl: parseLyl, lys: parseLys, lqe: parseLqe };
  let source: TTMLLyric;
  if (ext === 'ttml') {
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (xml.documentElement.localName !== 'tt' || xml.querySelector('parsererror')) throw new Error('TTML 的 XML 格式不完整。');
    // AMLL 1.0.1 silently skips any paragraph without an iTunes key. Supply
    // private keys only on the in-memory copy and reject partial parses.
    const body = xml.getElementsByTagNameNS('*', 'body')[0];
    const cues = Array.from(body?.getElementsByTagNameNS('*', 'p') ?? []);
    if (!cues.length || cues.length > 3000) throw new Error('TTML 需要 1 到 3,000 行歌詞。');
    for (const cue of cues) {
      if (!Array.from(cue.attributes).some(a => a.localName === 'key' && a.value)) {
        cue.setAttributeNS('http://music.apple.com/lyric-ttml-internal', 'itunes:key', id());
      }
    }
    const parsed = TTMLParser.parse(new XMLSerializer().serializeToString(xml));
    if (parsed.lines.length !== cues.length) throw new Error('無法完整解析 TTML，請檢查每一行的時間與格式。');
    const translationLanguage = parsed.lines.flatMap(l => l.translations ?? [])
      .find(t => /^zh-(Hant|TW|HK|MO)\b/i.test(t.language ?? ''))?.language;
    source = toAmllLyrics(parsed, { translationLanguage });
  } else if (Object.hasOwn(parsers, ext)) {
    source = { lines: parsers[ext as keyof typeof parsers](text), metadata: [] };
  } else {
    source = parseTimedLrc(text, duration);
  }
  if (!source.lines.length || !source.lines.some(l => lineText(l).trim())) throw new Error('找不到有效歌詞，請確認格式與時間戳記。');
  if (source.lines.length > 3000 || source.lines.reduce((sum, l) => sum + l.words.length, 0) > 30000) throw new Error('歌詞超過 3,000 行或 30,000 個時間片段。');
  const valid = (x: { startTime: number; endTime: number }) =>
    Number.isFinite(x.startTime) && Number.isFinite(x.endTime) && x.startTime >= 0 && x.endTime >= x.startTime;
  for (const [index, l] of (source.lines as NativeLine[]).entries()) {
    if (!valid(l) || l.endTime === l.startTime || !l.words.length || !l.words.every(w => valid(w) && (!w.ruby || w.ruby.every(valid)))) {
      throw new Error('第 ' + (index + 1) + ' 行的時間或文字無效。');
    }
  }
  return source;
}

// CD-Booklet supports one main line and a translation. Do not silently drop
// overlapping voices or merge two independent lines at the same timestamp.
export function toProject(lines: NativeLine[], duration: number, offset: number): LyricLine[] {
  if (lines.some(l => l.isBG)) throw new Error('含背景人聲，請先拆成單一主唱軌再套用。');
  const rows = lines.map(l => ({
    id: id(), startTime: l.startTime / 1000, endTime: l.endTime / 1000,
    original: lineText(l), translation: l.translatedLyric,
  })).sort((a, b) => a.startTime - b.startTime);
  const [problem] = validateLyrics(rows, duration, offset);
  if (problem) throw new Error(problem + '。請修正來源再套用。');
  return normalizeLines(rows, duration);
}
