import { randomUUID } from 'node:crypto';
import { storage } from '../lib/storage.js';
import { NotFoundError, ValidationError, UpstreamError } from '../lib/errors.js';
import { env } from '../config/env.js';
import { contentClassForMime, trackObject } from './storage-inventory.service.js';

export const MEDIA_TYPES = {
  'image/jpeg': { kind: 'image', ext: 'jpg', mb: 5 },
  'image/png': { kind: 'image', ext: 'png', mb: 5 },
  'video/mp4': { kind: 'video', ext: 'mp4', mb: 16 },
  'audio/mpeg': { kind: 'audio', ext: 'mp3', mb: 16 },
  'audio/mp4': { kind: 'audio', ext: 'm4a', mb: 16 },
  'audio/aac': { kind: 'audio', ext: 'aac', mb: 16 },
  'audio/ogg': { kind: 'audio', ext: 'ogg', mb: 16 },
  'audio/amr': { kind: 'audio', ext: 'amr', mb: 16 },
  'application/pdf': { kind: 'document', ext: 'pdf', mb: 16 },
};

export function ownedMediaKey(tenantId, key) {
  return (
    typeof key === 'string' &&
    new RegExp(`^bot-media/${tenantId}/[a-f0-9-]{36}\\.(jpg|png|mp4|mp3|m4a|aac|ogg|amr|pdf)$`).test(key)
  );
}

export function validateMedia(buffer, mime) {
  const type = MEDIA_TYPES[mime];
  if (!type || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > type.mb * 1024 * 1024)
    throw new ValidationError([], 'Unsupported file or file exceeds the upload limit.');
  const signature = buffer.subarray(0, 12);
  const matches = {
    'image/jpeg': () => signature[0] === 255 && signature[1] === 216 && signature[2] === 255,
    'image/png': () => signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'application/pdf': () => signature.toString('ascii').startsWith('%PDF-'),
    'video/mp4': () => signature.toString('ascii', 4, 8) === 'ftyp',
    'audio/mp4': () => signature.toString('ascii', 4, 8) === 'ftyp',
    'audio/ogg': () => signature.toString('ascii', 0, 4) === 'OggS',
    'audio/amr': () => signature.toString('ascii').startsWith('#!AMR'),
    'audio/mpeg': () =>
      signature.toString('ascii', 0, 3) === 'ID3' || (signature[0] === 255 && (signature[1] & 224) === 224),
    'audio/aac': () => signature[0] === 255 && (signature[1] & 246) === 240,
  };
  if (!matches[mime]?.())
    throw new ValidationError([], 'The file content does not match its selected format.');
  return type;
}

export async function storeBotMedia(tenantId, buffer, mime, filename) {
  const type = validateMedia(buffer, mime);
  const id = randomUUID();
  const key = `bot-media/${tenantId}/${id}.${type.ext}`;
  await storage().put(key, buffer, { contentType: mime });
  // Phase 48.2: bot pictures and media, in the storage inventory.
  await trackObject({
    tenantId,
    category: 'BOT_MEDIA',
    contentClass: contentClassForMime(mime),
    bytes: buffer.length,
    ownerType: 'bot_media',
    ownerId: id,
    name: filename,
    storageKey: key,
  });
  return {
    mediaKey: key,
    mimeType: mime,
    mediaType: type.kind,
    filename: filename.replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 150),
    size: buffer.length,
  };
}

/** Read only this workspace's bot assets, for authenticated editor previews. */
export async function readBotMedia(tenantId, key) {
  if (!ownedMediaKey(tenantId, key)) throw new NotFoundError('Media');
  const extension = key.split('.').at(-1);
  const mimeType = Object.entries(MEDIA_TYPES).find(([, type]) => type.ext === extension)?.[0];
  const bytes = await storage().get(key);
  if (!bytes) throw new NotFoundError('Media');
  return { bytes, mimeType };
}

// Explicit search, with bounded cache and no customer-controlled upstream URL.
const places = new Map();
export async function searchBotLocations(query) {
  const key = query.toLowerCase();
  const cached = places.get(key);
  if (cached && cached.until > Date.now()) return cached.results;
  try {
    const url = new URL(env.BOT_GEOCODER_URL);
    url.searchParams.set('limit', '5');
    url.searchParams.set('q', query);
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error('Search unavailable');
    const payload = await response.json();
    const results = (payload.features ?? [])
      .slice(0, 5)
      .map((feature) => {
        const p = feature.properties ?? {};
        return {
          name: p.name ?? p.city ?? '',
          address: [...new Set([p.name, p.street, p.city, p.state, p.country].filter(Boolean))].join(', '),
          longitude: feature.geometry?.coordinates?.[0],
          latitude: feature.geometry?.coordinates?.[1],
        };
      })
      .filter((place) => Number.isFinite(place.latitude) && Number.isFinite(place.longitude));
    if (places.size >= 200) places.delete(places.keys().next().value);
    places.set(key, { results, until: Date.now() + 300_000 });
    return results;
  } catch (cause) {
    throw new UpstreamError('location search; retry or enter coordinates manually', cause);
  }
}
