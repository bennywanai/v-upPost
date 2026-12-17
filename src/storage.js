import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';

/** Local-disk media store. Swap for S3/R2 in production. */
export function createStorage(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    async save(part) {
      const ext = path.extname(part.filename ?? '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
      const file = path.join(dir, crypto.randomUUID() + ext);
      await pipeline(part.file, fs.createWriteStream(file));
      if (part.file.truncated) {
        fs.rmSync(file, { force: true });
        const err = new Error('file too large');
        err.statusCode = 413;
        throw err;
      }
      return { path: file, filename: part.filename, mime: part.mimetype };
    },
    remove(items) {
      for (const m of items) if (m.path) fs.rmSync(m.path, { force: true });
    },
  };
}
