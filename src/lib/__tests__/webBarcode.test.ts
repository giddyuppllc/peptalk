import { WEB_BARCODE_FORMATS, createWebBarcodeDetector, firstBarcode, pickFormats } from '../webBarcode';

describe('webBarcode', () => {
  it('asks only for retail formats the browser supports', () => {
    expect(pickFormats(['qr_code', 'ean_13', 'upc_a', 'aztec'])).toEqual(['ean_13', 'upc_a']);
    expect(pickFormats(['qr_code'])).toEqual([]);
  });

  it('returns the first non-empty code', () => {
    expect(firstBarcode([{ rawValue: '' }, { rawValue: ' 0123456789012 ' }])).toBe('0123456789012');
    expect(firstBarcode([])).toBeNull();
    expect(firstBarcode(undefined)).toBeNull();
  });

  it('no BarcodeDetector (Safari on iOS) means no detector', async () => {
    await expect(createWebBarcodeDetector({})).resolves.toBeNull();
  });

  it('a browser with no retail formats means no detector', async () => {
    class BD { static async getSupportedFormats() { return ['qr_code']; } }
    await expect(createWebBarcodeDetector({ BarcodeDetector: BD })).resolves.toBeNull();
  });

  it('a supporting browser gets a detector for the retail formats', async () => {
    const made: unknown[] = [];
    class BD {
      constructor(opts: unknown) { made.push(opts); }
      static async getSupportedFormats() { return [...WEB_BARCODE_FORMATS, 'qr_code']; }
      async detect() { return [{ rawValue: '5000112637922' }]; }
    }
    const d = await createWebBarcodeDetector({ BarcodeDetector: BD });
    expect(d).not.toBeNull();
    expect(made).toEqual([{ formats: [...WEB_BARCODE_FORMATS] }]);
    expect(firstBarcode(await d!.detect({}))).toBe('5000112637922');
  });
});
