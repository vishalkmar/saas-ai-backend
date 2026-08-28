/**
 * What the platform accepts, and what it becomes (module 13.04).
 *
 * One table, because the alternative is an extension list in the validator, a
 * MIME list in the signer, an `accept` attribute in the UI and a switch in the
 * parser — four places that drift until a customer can upload something nothing
 * downstream can read.
 *
 * `resourceType` is Cloudinary's classification, which is not the obvious one:
 * **PDFs are `image`**, because Cloudinary rasterises and pages them. Filing a
 * PDF as `raw` still stores it but loses the page count and thumbnails.
 *
 * `maxMb` is per-category, under the platform ceiling in `MAX_UPLOAD_MB`. A
 * 50MB spreadsheet is almost always a mistake; a 50MB video is a short clip.
 */

/** @typedef {import('@prisma/client').DataSourceType} DataSourceType */

export const UPLOAD_TYPES = [
  {
    type: 'PDF',
    label: 'PDF',
    extensions: ['.pdf'],
    mimeTypes: ['application/pdf'],
    resourceType: 'image',
    maxMb: 50,
    category: 'documents',
  },
  {
    type: 'DOCX',
    label: 'Word document',
    extensions: ['.docx', '.doc'],
    mimeTypes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
    ],
    resourceType: 'raw',
    maxMb: 25,
    category: 'documents',
  },
  {
    type: 'XLSX',
    label: 'Spreadsheet',
    extensions: ['.xlsx', '.xls'],
    mimeTypes: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
    ],
    resourceType: 'raw',
    maxMb: 25,
    category: 'documents',
  },
  {
    type: 'PPTX',
    label: 'Presentation',
    extensions: ['.pptx', '.ppt'],
    mimeTypes: [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-powerpoint',
    ],
    resourceType: 'raw',
    maxMb: 50,
    category: 'documents',
  },
  {
    type: 'CSV',
    label: 'CSV',
    extensions: ['.csv', '.tsv'],
    mimeTypes: ['text/csv', 'text/tab-separated-values', 'application/csv'],
    resourceType: 'raw',
    maxMb: 25,
    category: 'documents',
  },
  {
    type: 'RAW_TEXT',
    label: 'Text',
    extensions: ['.txt', '.md', '.markdown'],
    mimeTypes: ['text/plain', 'text/markdown'],
    resourceType: 'raw',
    maxMb: 10,
    category: 'documents',
  },
  {
    type: 'IMAGE',
    label: 'Image',
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
    mimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    resourceType: 'image',
    maxMb: 15,
    category: 'media',
  },
  {
    type: 'AUDIO',
    label: 'Audio',
    extensions: ['.mp3', '.wav', '.m4a', '.ogg'],
    mimeTypes: ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg'],
    // Cloudinary files audio under `video`. Not a mistake — same pipeline.
    resourceType: 'video',
    maxMb: 50,
    category: 'media',
  },
  {
    type: 'VIDEO',
    label: 'Video',
    extensions: ['.mp4', '.mov', '.webm'],
    mimeTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
    resourceType: 'video',
    maxMb: 50,
    category: 'media',
  },
];

const BY_TYPE = new Map(UPLOAD_TYPES.map((entry) => [entry.type, entry]));

/**
 * Classify a filename, cross-checking the declared MIME type.
 *
 * **The extension decides**, not the MIME type. The browser's `file.type` is a
 * guess derived from the OS registry — it is empty for `.md` on most machines
 * and wrong for `.csv` on many — while the extension is what the person who
 * made the file chose. A declared MIME that contradicts the extension is
 * reported as a mismatch rather than silently preferred either way.
 *
 * @param {string} filename
 * @param {string} [mimeType]
 * @returns {{ ok: true, entry: typeof UPLOAD_TYPES[number], mismatch: boolean }
 *          | { ok: false, reason: 'no-extension'|'unsupported', extension: string }}
 */
export function classifyUpload(filename, mimeType = '') {
  const name = String(filename ?? '').trim();
  const dot = name.lastIndexOf('.');

  if (dot <= 0 || dot === name.length - 1) {
    return { ok: false, reason: 'no-extension', extension: '' };
  }

  const extension = name.slice(dot).toLowerCase();
  const entry = UPLOAD_TYPES.find((candidate) => candidate.extensions.includes(extension));

  if (!entry) return { ok: false, reason: 'unsupported', extension };

  const declared = String(mimeType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  return {
    ok: true,
    entry,
    mismatch: Boolean(declared) && !entry.mimeTypes.includes(declared),
  };
}

/** @param {DataSourceType} type */
export function uploadTypeFor(type) {
  return BY_TYPE.get(type) ?? null;
}

/** Every accepted extension, for the file picker's `accept` attribute. */
export function acceptedExtensions() {
  return UPLOAD_TYPES.flatMap((entry) => entry.extensions);
}

/** The catalog as the dashboard needs it — grouped, with limits in MB. */
export function uploadCatalog() {
  return UPLOAD_TYPES.map(({ type, label, extensions, maxMb, category }) => ({
    type,
    label,
    extensions,
    maxMb,
    category,
  }));
}
