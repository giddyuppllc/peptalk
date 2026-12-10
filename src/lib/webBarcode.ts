/**
 * Retail barcodes on the PWA, using the browser's own BarcodeDetector (no
 * extra package).
 *
 * expo-camera's web build only ever detects QR codes (it enables its scanner
 * only when barcodeTypes includes 'qr'), so the food barcode scanner opened
 * the camera on app.peptalk.bio and never read an EAN/UPC. Chrome on Android
 * ships BarcodeDetector; Safari on iOS does not — there the scanner says so
 * and offers search and the photo scan instead.
 */

/** BarcodeDetector names for the formats the native scanner reads. */
export const WEB_BARCODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39'] as const;

export interface WebBarcodeDetector {
  detect(source: unknown): Promise<{ rawValue?: string; format?: string }[]>;
}

/** The formats to ask for, given what the browser says it supports. */
export function pickFormats(supported: readonly string[]): string[] {
  const s = new Set(supported);
  return WEB_BARCODE_FORMATS.filter((f) => s.has(f));
}

/** First usable code from a detect() result. */
export function firstBarcode(results: { rawValue?: string }[] | null | undefined): string | null {
  for (const r of results ?? []) {
    const v = typeof r?.rawValue === 'string' ? r.rawValue.trim() : '';
    if (v) return v;
  }
  return null;
}

/**
 * A detector for retail barcodes, or null when this browser cannot read them
 * (no BarcodeDetector, or none of the retail formats supported).
 */
export async function createWebBarcodeDetector(g: any = globalThis): Promise<WebBarcodeDetector | null> {
  const Ctor = g?.BarcodeDetector;
  if (typeof Ctor !== 'function') return null;
  try {
    const supported: string[] =
      typeof Ctor.getSupportedFormats === 'function' ? await Ctor.getSupportedFormats() : [...WEB_BARCODE_FORMATS];
    const formats = pickFormats(supported);
    if (formats.length === 0) return null;
    return new Ctor({ formats }) as WebBarcodeDetector;
  } catch {
    return null;
  }
}
