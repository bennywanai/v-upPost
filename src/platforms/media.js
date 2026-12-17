import fs from 'node:fs';
import { timeout, DOWNLOAD_TIMEOUT_MS } from './http.js';

/** Load a stored media item (local file or remote URL) as a Blob for upload. */
export async function mediaBlob(item, fetchImpl = fetch) {
  if (item.path) return fs.openAsBlob(item.path, { type: item.mime ?? 'application/octet-stream' });
  const res = await fetchImpl(item.url, { signal: timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`could not download media ${item.url}: HTTP ${res.status}`);
  const blob = await res.blob();
  return item.mime ? new Blob([blob], { type: item.mime }) : blob;
}
