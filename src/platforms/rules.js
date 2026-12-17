/**
 * Static per-platform constraints, checked before a post is accepted so callers
 * get a 400 up front instead of a failure minutes later in the queue.
 *
 * separateTitle: the platform has its own title field, so the caption is the
 * description alone. Otherwise the caption is description, falling back to title.
 */
const ALL = ['video', 'photo', 'text'];
const MEDIA = ['video', 'photo'];

export const PLATFORMS = {
  tiktok:          { label: 'TikTok',          types: MEDIA,             captionMax: 2200,  maxPhotos: 35, utf16: true, photoMimes: ['image/jpeg', 'image/webp'] },
  instagram:       { label: 'Instagram',       types: MEDIA,             captionMax: 2200,  maxPhotos: 10, photoMimes: ['image/jpeg'], mixedCarousel: true },
  youtube:         { label: 'YouTube',         types: ['video'],         captionMaxBytes: 5000, titleRequired: true, titleMax: 100, separateTitle: true, noAngleBrackets: true },
  linkedin:        { label: 'LinkedIn',        types: ALL,               captionMax: 3000,  maxPhotos: 9 },
  facebook:        { label: 'Facebook',        types: ALL,               captionMax: 63206, maxPhotos: 10 },
  x:               { label: 'X (Twitter)',     types: ALL,               captionMax: 280,   maxPhotos: 4 },
  threads:         { label: 'Threads',         types: ALL,               captionMax: 500,   maxPhotos: 20, mixedCarousel: true },
  pinterest:       { label: 'Pinterest',       types: MEDIA,             captionMax: 500,   maxPhotos: 5, titleMax: 100, separateTitle: true },
  reddit:          { label: 'Reddit',          types: ALL,               captionMax: 40000, maxPhotos: 20, titleRequired: true, titleMax: 300, separateTitle: true },
  bluesky:         { label: 'Bluesky',         types: ['photo', 'text'], captionMax: 300,   maxPhotos: 4 },
  telegram:        { label: 'Telegram',        types: ALL,               captionMax: 4096,  mediaCaptionMax: 1024, maxPhotos: 10 },
  discord:         { label: 'Discord',         types: ALL,               captionMax: 2000,  maxPhotos: 10 },
  mastodon:        { label: 'Mastodon',        types: ALL,               captionMax: 500,   maxPhotos: 4 },
  google_business: { label: 'Google Business', types: ['photo', 'text'], captionMax: 1500,  maxPhotos: 10 },
};

export const PLATFORM_NAMES = Object.keys(PLATFORMS);

const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic' };
/** The media item's MIME type, from the upload or the URL's file extension; null if unknown. */
function mimeOf(m) {
  if (m.mime && m.mime !== 'application/octet-stream') return m.mime.toLowerCase();
  const ext = /\.[a-z0-9]+$/i.exec(m.filename ?? '')?.[0]?.toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

export function captionFor(platform, post) {
  const rule = PLATFORMS[platform];
  if (rule?.separateTitle) return post.description ?? '';
  return post.description ?? post.title ?? '';
}

/** Returns a list of human-readable problems; empty means the post is valid everywhere. */
export function validatePost(post) {
  const errors = [];
  const photos = post.media.filter((m) => m.kind === 'photo').length;
  const videos = post.media.filter((m) => m.kind === 'video').length;

  if (post.type === 'video' && videos !== 1) errors.push('exactly one video is required');
  if (post.type === 'photo' && photos < 1) errors.push('at least one photo is required');
  if (post.type === 'text' && !(post.description ?? post.title)) errors.push('text is required');

  for (const p of post.platforms) {
    const rule = PLATFORMS[p];
    if (!rule) {
      errors.push(`${p}: unsupported platform`);
      continue;
    }
    if (!rule.types.includes(post.type)) errors.push(`${p}: ${post.type} posts are not supported`);
    if (rule.titleRequired && !post.title) errors.push(`${p}: title is required`);
    if (rule.titleMax && post.title && [...post.title].length > rule.titleMax) {
      errors.push(`${p}: title exceeds ${rule.titleMax} characters`);
    }
    const max = post.type !== 'text' && rule.mediaCaptionMax ? rule.mediaCaptionMax : rule.captionMax;
    const caption = captionFor(p, post);
    // TikTok counts UTF-16 units (an emoji is 2); the others count characters.
    const length = rule.utf16 ? caption.length : [...caption].length;
    if (max && length > max) errors.push(`${p}: caption exceeds ${max} characters`);
    if (rule.captionMaxBytes && Buffer.byteLength(caption, 'utf8') > rule.captionMaxBytes) {
      errors.push(`${p}: description exceeds ${rule.captionMaxBytes} bytes (UTF-8; a Chinese character is 3 bytes)`);
    }
    if (rule.noAngleBrackets && /[<>]/.test(`${post.title ?? ''}${caption}`)) {
      errors.push(`${p}: title and description cannot contain < or >`);
    }
    if (rule.maxPhotos && photos > rule.maxPhotos) errors.push(`${p}: at most ${rule.maxPhotos} photos`);
    if (post.type === 'photo') {
      if (videos && !rule.mixedCarousel) errors.push(`${p}: photo posts cannot contain videos`);
      if (rule.photoMimes) {
        const bad = post.media.filter((m) => m.kind === 'photo' && mimeOf(m) && !rule.photoMimes.includes(mimeOf(m)));
        if (bad.length) errors.push(`${p}: photos must be ${rule.photoMimes.join(' or ')} (got ${[...new Set(bad.map(mimeOf))].join(', ')})`);
      }
    }
  }
  return errors;
}
