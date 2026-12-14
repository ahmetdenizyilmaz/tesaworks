import player from './player.html?raw';
import motion from './motion.css?raw';
import presentation from './presentation.js?raw';
import presentationStyles from './presentation.css?raw';
import { slideLayers, slideSvg } from './artwork';
import type { Story } from './story';

export function storyHtml(story: Story) {
  const tr = story.lang === 'tr';
  const pages = story.slides
    .map((_, i) => '<section ' + (i ? 'hidden' : '') + '>' + slideSvg(story, i) + '</section>')
    .join('');
  const slots: Record<string, string> = {
    PRESENTATION: presentation, STYLES: presentationStyles,
    ENTER: tr ? 'Tam ekran' : 'Full screen', EXIT: tr ? 'Tam ekrandan çık' : 'Exit full screen',
    UNAVAILABLE: tr ? 'Bu pencerede tam ekran kullanılamıyor.' : 'Full screen is unavailable in this window.',
    LANG: story.lang, SLIDES: pages, MOTION: motion, REPLAY: tr ? 'Tekrar oynat' : 'Replay', PREV: tr ? 'Önceki' : 'Previous',
    NEXT: tr ? 'Sonraki' : 'Next', PLAY: tr ? 'Oynat' : 'Play', PAUSE: tr ? 'Duraklat' : 'Pause',
  };
  return player.replace(/@@([A-Z]+)@@/g, (_, key: string) => slots[key]);
}

export function videoMime() {
  if (typeof MediaRecorder === 'undefined' || typeof HTMLCanvasElement.prototype.captureStream !== 'function')
    return '';
  return (
    ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    ) ?? ''
  );
}

function imageFrom(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(Error('image_failed'));
    };
    img.src = url;
  });
}

export async function storyImage(story: Story, index: number): Promise<Blob> {
  const frame = await imageFrom(slideSvg(story, index));
  const canvas = document.createElement('canvas');
  canvas.width = frame.naturalWidth * 2;
  canvas.height = frame.naturalHeight * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('image_failed');
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('image_failed')), 'image/png'));
}

export async function storyVideo(
  story: Story,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
  seconds = 6,
): Promise<Blob> {
  const mime = videoMime();
  if (!mime) throw Error('video_unavailable');
  const frames = await Promise.all(story.slides.map(async (_, i) => {
    const { svg, frame, art, copy, w, h, cx, cy } = slideLayers(story, i);
    const images = await Promise.all([frame, art, copy].map(layer => imageFrom(svg(layer))));
    return { images, w, h, cx, cy };
  }));
  signal.throwIfAborted();
  const canvas = document.createElement('canvas'),
    wide = story.aspect === '16:9';
  canvas.width = wide ? 1280 : 720;
  canvas.height = wide ? 720 : 1280;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx || !frames.length) throw Error('video_unavailable');
  const paint = (index: number, time: number) => {
    const { images, w, h, cx, cy } = frames[index];
    const arrival = Math.min(1, time / .72);
    const ease = 1 - (1 - arrival) ** 4;
    const scale = .72 + .28 * ease + .023 * Math.min(1, time / seconds);
    ctx.save();
    ctx.scale(canvas.width / w, canvas.height / h);
    ctx.drawImage(images[0], 0, 0);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((ease - 1) * .25);
    ctx.scale(scale, scale);
    ctx.drawImage(images[1], -cx, -cy);
    ctx.restore();
    ctx.globalAlpha *= ease;
    ctx.drawImage(images[2], 0, (1 - ease) * 48);
    ctx.restore();
  };
  paint(0, 0);
  const stream = canvas.captureStream(24);
  try {
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3500000 });
    return await new Promise<Blob>((resolve, reject) => {
      const chunks: Blob[] = [];
      let timer = 0;
      const cleanup = () => {
        clearInterval(timer);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        if (recorder.state !== 'inactive') recorder.stop();
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      recorder.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      recorder.onerror = () => {
        cleanup();
        reject(Error('video_failed'));
      };
      recorder.onstop = () => {
        cleanup();
        if (!signal.aborted) {
          const blob = new Blob(chunks, { type: 'video/webm' });
          if (blob.size) resolve(blob);
          else reject(Error('video_failed'));
        }
      };
      recorder.start(1000);
      signal.addEventListener('abort', abort, { once: true });
      let index = 0,
        started = performance.now();
      timer = window.setInterval(() => {
        const t = (performance.now() - started) / 1000;
        if (t >= seconds) {
          if (index === frames.length - 1) {
            clearInterval(timer);
            onProgress(1);
            recorder.stop();
            return;
          }
          index++;
          started = performance.now();
        }
        const phase = (performance.now() - started) / 1000;
        paint(index, phase);
        if (index > 0 && phase < 0.28) {
          ctx.globalAlpha = 1 - phase / 0.28;
          paint(index - 1, seconds);
          ctx.globalAlpha = 1;
        }
        onProgress((index + Math.min(1, phase / seconds)) / frames.length);
      }, 1000 / 24);
    });
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}
