// The extension a downloaded resource gets in media/<key>.<ext>. lark-cli
// exposes the response Content-Type (not Content-Disposition), so that comes
// first; generic or missing types fall back to the file's magic bytes.
import { open } from "node:fs/promises";

const BY_CONTENT_TYPE: ReadonlyMap<string, string> = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["image/svg+xml", ".svg"],
  ["image/heic", ".heic"],
  ["image/bmp", ".bmp"],
  ["image/tiff", ".tiff"],
  ["application/pdf", ".pdf"],
  ["video/mp4", ".mp4"],
  ["video/quicktime", ".mov"],
  ["video/3gpp", ".3gp"],
  ["video/x-msvideo", ".avi"],
  ["video/webm", ".webm"],
  ["audio/mpeg", ".mp3"],
  ["audio/mp4", ".m4a"],
  ["audio/ogg", ".ogg"],
  ["audio/opus", ".opus"],
  ["audio/amr", ".amr"],
  ["audio/wav", ".wav"],
  ["text/plain", ".txt"],
  ["text/html", ".html"],
  ["text/css", ".css"],
  ["text/csv", ".csv"],
  ["application/zip", ".zip"],
  ["application/x-zip-compressed", ".zip"],
  ["application/x-rar-compressed", ".rar"],
  ["application/vnd.rar", ".rar"],
  ["application/x-7z-compressed", ".7z"],
  ["application/gzip", ".gz"],
  ["application/json", ".json"],
  ["application/xml", ".xml"],
  ["application/msword", ".doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.ms-excel", ".xls"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["application/vnd.ms-powerpoint", ".ppt"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
]);

const ascii = (bytes: Uint8Array, start: number, end: number): string => String.fromCharCode(...bytes.subarray(start, end));
const startsWith = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((byte, index) => bytes[offset + index] === byte);

// [test, extension], first match wins.
const MAGIC: ReadonlyArray<readonly [(head: Uint8Array) => boolean, string]> = [
  [(h) => startsWith(h, [0x89, 0x50, 0x4e, 0x47]), ".png"],
  [(h) => startsWith(h, [0xff, 0xd8, 0xff]), ".jpg"],
  [(h) => ascii(h, 0, 4) === "GIF8", ".gif"],
  [(h) => ascii(h, 0, 4) === "RIFF" && ascii(h, 8, 12) === "WEBP", ".webp"],
  [(h) => ascii(h, 0, 4) === "RIFF" && ascii(h, 8, 12) === "WAVE", ".wav"],
  [(h) => ascii(h, 0, 4) === "RIFF" && ascii(h, 8, 12) === "AVI ", ".avi"],
  [(h) => ascii(h, 0, 5) === "%PDF-", ".pdf"],
  [(h) => ascii(h, 4, 8) === "ftyp" && ["heic", "heix", "mif1"].includes(ascii(h, 8, 12)), ".heic"],
  [(h) => ascii(h, 4, 8) === "ftyp" && ascii(h, 8, 10) === "qt", ".mov"],
  [(h) => ascii(h, 4, 8) === "ftyp" && ascii(h, 8, 11) === "M4A", ".m4a"],
  [(h) => ascii(h, 4, 8) === "ftyp", ".mp4"],
  [(h) => ascii(h, 0, 4) === "OggS" && ascii(h, 28, 36) === "OpusHead", ".opus"],
  [(h) => ascii(h, 0, 4) === "OggS", ".ogg"],
  [(h) => ascii(h, 0, 5) === "#!AMR", ".amr"],
  [(h) => ascii(h, 0, 3) === "ID3" || startsWith(h, [0xff, 0xfb]) || startsWith(h, [0xff, 0xf3]), ".mp3"],
  [(h) => startsWith(h, [0x1a, 0x45, 0xdf, 0xa3]), ".webm"],
  [(h) => startsWith(h, [0x50, 0x4b, 0x03, 0x04]), ".zip"],
  [(h) => ascii(h, 0, 4) === "Rar!", ".rar"],
  [(h) => startsWith(h, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), ".7z"],
  [(h) => startsWith(h, [0x1f, 0x8b]), ".gz"],
  [(h) => startsWith(h, [0xd0, 0xcf, 0x11, 0xe0]), ".doc"],
  [(h) => ascii(h, 0, 2) === "BM", ".bmp"],
  [(h) => startsWith(h, [0x49, 0x49, 0x2a, 0x00]) || startsWith(h, [0x4d, 0x4d, 0x00, 0x2a]), ".tiff"],
];

export function extensionFor(contentType: string | undefined, head: Uint8Array): string {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  const fromType = mediaType === undefined ? undefined : BY_CONTENT_TYPE.get(mediaType);
  if (fromType !== undefined) return fromType;
  return MAGIC.find(([matches]) => matches(head))?.[1] ?? ".bin";
}

export async function mediaExtension(file: string, contentType: string | undefined): Promise<string> {
  const handle = await open(file, "r");
  try {
    const head = new Uint8Array(64);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return extensionFor(contentType, head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
