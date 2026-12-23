import type { InputFormat } from '@cie/contracts';
import { ACCEPTED_EXTENSIONS } from './limits';

export type DetectResult =
  | { ok: true; format: InputFormat }
  | { ok: false; code: 'unsupported_media_type' | 'invalid_file'; message: string };

const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a', '.flac', '.ogg', '.oga', '.opus', '.webm', '.mp4', '.aac', '.wma', '.amr']);
const AUDIO_NOT_SUPPORTED = 'This is a recording, not a transcript file. Upload WAV and MP3 recordings as recordings; transcripts are .csv or .jsonl files.';

export function fileExtension(fileName: string | undefined | null): string | null {
  if (!fileName) return null;
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(fileName.trim());
  return match?.[1] ? `.${match[1].toLowerCase()}` : null;
}

function looksLikeAudio(head: Buffer): boolean {
  const ascii = (start: number, end: number) => head.subarray(start, end).toString('latin1');
  return (
    (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') ||
    ascii(0, 3) === 'ID3' ||
    ascii(0, 4) === 'fLaC' ||
    ascii(0, 4) === 'OggS' ||
    ascii(4, 8) === 'ftyp' ||
    (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) || // Matroska/WebM
    (head[0] === 0xff && head[1] !== undefined && (head[1] & 0xe0) === 0xe0) // MPEG audio frame sync
  );
}

/** Decides the format from the file's content; the extension is only used to refuse clearly wrong files. */
export function detectFormat(head: Buffer, fileName: string | undefined | null): DetectResult {
  const ext = fileExtension(fileName);
  if (ext && AUDIO_EXTENSIONS.has(ext)) return { ok: false, code: 'unsupported_media_type', message: AUDIO_NOT_SUPPORTED };
  if (ext && !(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, code: 'unsupported_media_type', message: 'Unsupported file type. Upload a .csv or .jsonl file.' };
  }
  if (looksLikeAudio(head)) return { ok: false, code: 'unsupported_media_type', message: AUDIO_NOT_SUPPORTED };
  if (head.includes(0x00)) {
    return { ok: false, code: 'unsupported_media_type', message: 'The file looks binary. Upload UTF-8 CSV or JSONL text.' };
  }
  const text = head.toString('utf8').replace(/^\uFEFF/, '');
  const first = text.trimStart()[0];
  if (first === undefined) return { ok: false, code: 'invalid_file', message: 'The file is empty.' };
  if (first === '{') return { ok: true, format: 'jsonl' };
  if (first === '[') {
    return { ok: false, code: 'invalid_file', message: 'JSON arrays are not supported. Upload JSON Lines: one object per line.' };
  }
  return { ok: true, format: 'csv' };
}
