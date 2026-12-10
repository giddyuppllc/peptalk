/**
 * Read a photo URI as bare base64 (no `data:` prefix) for the vision functions
 * (food-scan, aimee-pantry-scan, lab-scan) — on native AND on the PWA.
 *
 * Why this exists: meal scan, pantry scan and lab OCR all called
 * expo-file-system's readAsStringAsync. On web that module is an empty stub
 * (no readAsStringAsync), so every scan on app.peptalk.bio threw before
 * reaching the server — ai_usage_log shows no food-scan since 2026-09-26 and
 * no lab-scan ever. On web the picker hands back a `blob:` URL and the camera a
 * `data:` URL; both are read here with fetch → Blob → FileReader.
 *
 * On web the picker and camera ignore `quality`, so a phone photo can arrive
 * full-size; it is re-encoded as JPEG no larger than WEB_MAX_EDGE px so it fits
 * the functions' 6 MB limit.
 */
import { Platform } from 'react-native';

export const WEB_MAX_EDGE = 1600;
export const WEB_JPEG_QUALITY = 0.72;

/** `data:image/png;base64,AAAA` → `AAAA`; bare base64 is returned unchanged. */
export function stripDataUrlPrefix(s: string): string {
  const i = s.indexOf(',');
  return s.startsWith('data:') && i >= 0 ? s.slice(i + 1) : s;
}

/** Target size for a downscale that keeps the aspect ratio. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error('Could not read the photo.'));
    r.onload = () => (typeof r.result === 'string' ? resolve(r.result) : reject(new Error('Could not read the photo.')));
    r.readAsDataURL(blob);
  });
}

/** Web only: re-encode as a bounded JPEG. Falls back to the original on any failure. */
async function downscaleOnWeb(dataUrl: string): Promise<string> {
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new (globalThis as any).Image() as HTMLImageElement;
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = dataUrl;
    });
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, WEB_MAX_EDGE);
    if (!width || !height) return dataUrl;
    const canvas = (globalThis as any).document.createElement('canvas') as HTMLCanvasElement;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', WEB_JPEG_QUALITY);
  } catch {
    return dataUrl;
  }
}

/** Web: a `data:` URL for any image URI (blob:, data:, http(s):), bounded in size. */
export async function readImageAsDataUrlOnWeb(uri: string): Promise<string> {
  const dataUrl = uri.startsWith('data:') ? uri : await blobToDataUrl(await (await fetch(uri)).blob());
  return downscaleOnWeb(dataUrl);
}

/** Bare base64 of the image at `uri`, on any platform. */
export async function readImageAsBase64(uri: string): Promise<string> {
  if (Platform.OS === 'web') {
    return stripDataUrlPrefix(await readImageAsDataUrlOnWeb(uri));
  }
  if (uri.startsWith('data:')) return stripDataUrlPrefix(uri);
  // expo-file-system v19: the classic API lives under /legacy.
  const FileSystem: any = await import('expo-file-system/legacy');
  return FileSystem.readAsStringAsync(uri, { encoding: 'base64' });
}
