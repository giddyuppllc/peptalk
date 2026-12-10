/**
 * Make a progress photo outlive the picker.
 *
 * The store kept the URI the picker returned. On the PWA that is a `blob:`
 * URL, which dies with the page — every progress photo vanished on reload. On
 * native it is a file in the picker's cache folder, which the OS may purge.
 *
 *   web    → a bounded JPEG data URL (lib/imageBase64), stored with the record
 *   native → a copy in documentDirectory/progress-photos/
 */
import { Platform } from 'react-native';
import { readImageAsDataUrlOnWeb } from './imageBase64';

export const PROGRESS_PHOTO_DIR = 'progress-photos/';

/** File name for a photo copy: stable, filesystem-safe, keeps a known extension. */
export function progressPhotoFileName(sourceUri: string, now: number = Date.now(), rand: string = Math.random().toString(36).slice(2, 8)): string {
  const ext = /\.(jpe?g|png|heic|heif|webp)(\?|#|$)/i.exec(sourceUri)?.[1]?.toLowerCase() ?? 'jpg';
  return `photo-${now}-${rand.replace(/[^a-z0-9]/gi, '')}.${ext === 'jpeg' ? 'jpg' : ext}`;
}

/** True for a URI that already lives in our own photo folder. */
export function isOwnedProgressPhoto(uri: string, documentDirectory: string | null | undefined): boolean {
  return !!documentDirectory && uri.startsWith(`${documentDirectory}${PROGRESS_PHOTO_DIR}`);
}

/** A durable URI for a just-picked photo. Falls back to the original URI on failure. */
export async function persistProgressPhoto(sourceUri: string): Promise<string> {
  try {
    if (Platform.OS === 'web') {
      return sourceUri.startsWith('data:') && sourceUri.length < 50_000
        ? sourceUri
        : await readImageAsDataUrlOnWeb(sourceUri);
    }
    const FileSystem: any = await import('expo-file-system/legacy');
    const docDir: string | null = FileSystem.documentDirectory;
    if (!docDir || isOwnedProgressPhoto(sourceUri, docDir)) return sourceUri;
    const dir = `${docDir}${PROGRESS_PHOTO_DIR}`;
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
    const dest = `${dir}${progressPhotoFileName(sourceUri)}`;
    await FileSystem.copyAsync({ from: sourceUri, to: dest });
    return dest;
  } catch {
    return sourceUri;
  }
}

/** Delete our copy of a removed photo. Never touches files we did not create. */
export async function discardProgressPhoto(uri: string): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const FileSystem: any = await import('expo-file-system/legacy');
    if (!isOwnedProgressPhoto(uri, FileSystem.documentDirectory)) return;
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    /* a leftover file is harmless */
  }
}
