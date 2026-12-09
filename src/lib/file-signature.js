/**
 * Does a file's content match the type it claims? (security phase)
 *
 * An upload's type was decided by its extension and the browser's declared
 * MIME type — both typed by the uploader. A file called `report.pdf` could be
 * an HTML page, a script or an executable, and the parsers downstream would be
 * fed whatever it really was. This reads the first bytes ("magic numbers")
 * and refuses a file whose content is not what its name says.
 *
 * It is a type check, not a malware check: that is `virus-scan.js`.
 */

const startsWith = (buffer, bytes, offset = 0) =>
  buffer.length >= offset + bytes.length && bytes.every((byte, i) => buffer[offset + i] === byte);
const ascii = (buffer, text, offset = 0) => startsWith(buffer, [...Buffer.from(text, 'latin1')], offset);

const ZIP = (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]);
const OLE = (b) => startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // .doc/.xls/.ppt
const FTYP = (b) => ascii(b, 'ftyp', 4); // mp4, mov, m4a

const IMAGE = (b) =>
  startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || // png
  startsWith(b, [0xff, 0xd8, 0xff]) || // jpeg
  ascii(b, 'GIF87a') ||
  ascii(b, 'GIF89a') ||
  (ascii(b, 'RIFF') && ascii(b, 'WEBP', 8));

const AUDIO = (b) =>
  ascii(b, 'ID3') || // mp3 with tags
  (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) || // mp3 frame sync
  (ascii(b, 'RIFF') && ascii(b, 'WAVE', 8)) ||
  ascii(b, 'OggS') ||
  FTYP(b) ||
  startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]); // webm audio

const VIDEO = (b) =>
  FTYP(b) ||
  ['moov', 'mdat', 'wide', 'free', 'skip'].some((atom) => ascii(b, atom, 4)) || // older QuickTime
  startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]); // webm / matroska

/**
 * Plain text: no NUL bytes in the first 64 KB and valid UTF-8 (a BOM is fine).
 * Binary renamed to `.txt`/`.csv` fails here.
 */
function TEXT(b) {
  const head = b.subarray(0, 65_536);
  if (head.includes(0)) return false;
  try {
    // A multi-byte character cut at the 64 KB boundary is not an error.
    new TextDecoder('utf-8', { fatal: true }).decode(head.length === b.length ? head : trimPartial(head));
    return true;
  } catch {
    return false;
  }
}

function trimPartial(buffer) {
  let end = buffer.length;
  for (let back = 1; back <= 3 && end - back >= 0; back += 1) {
    const byte = buffer[end - back];
    if ((byte & 0xc0) === 0xc0) return buffer.subarray(0, end - back); // a lead byte: cut before it
    if ((byte & 0x80) === 0) break;
  }
  return buffer;
}

const CHECKS = {
  PDF: (b) => ascii(b, '%PDF-'),
  DOCX: (b) => ZIP(b) || OLE(b),
  XLSX: (b) => ZIP(b) || OLE(b),
  PPTX: (b) => ZIP(b) || OLE(b),
  CSV: TEXT,
  RAW_TEXT: TEXT,
  IMAGE,
  AUDIO,
  VIDEO,
};

/**
 * @param {string} type  a DataSourceType from config/upload-types.js
 * @param {Buffer} buffer
 * @returns {boolean} true when the content is plausibly that type
 */
export function contentMatchesType(type, buffer) {
  const check = CHECKS[type];
  // An unknown type has no rule, and nothing unknown should get this far.
  if (!check) return false;
  return Buffer.isBuffer(buffer) && buffer.length > 0 && check(buffer);
}
