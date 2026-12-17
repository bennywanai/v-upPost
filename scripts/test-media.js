// Generates small, platform-friendly test media with ffmpeg:
// a 6 s 1080x1920 H.264/AAC MP4 (valid as a YouTube Short, TikTok video and Instagram Reel)
// and two 1080x1350 JPEGs (Instagram's preferred portrait size).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function makeTestMedia(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const video = path.join(dir, 'test-video.mp4');
  const photos = [path.join(dir, 'test-photo-1.jpg'), path.join(dir, 'test-photo-2.jpg')];
  const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  try {
    if (!fs.existsSync(video)) {
      ff('-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', '-shortest', video);
    }
    for (const [i, p] of photos.entries()) {
      if (!fs.existsSync(p)) {
        ff('-f', 'lavfi', '-i', `testsrc2=size=1080x1350:duration=1,drawbox=x=0:y=0:w=1080:h=120:color=${i ? 'blue' : 'red'}@0.8:t=fill`,
          '-frames:v', '1', '-q:v', '3', p);
      }
    }
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('ffmpeg is not installed: install it, or pass --video / --photo files');
    throw err;
  }
  return { video, photos };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(makeTestMedia(process.argv[2] ?? 'data/test-media'));
}
