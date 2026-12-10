import { fitWithin, readImageAsBase64, stripDataUrlPrefix } from '../imageBase64';

describe('stripDataUrlPrefix', () => {
  it('removes a data URL prefix of any image type', () => {
    expect(stripDataUrlPrefix('data:image/png;base64,iVBOR')).toBe('iVBOR');
    expect(stripDataUrlPrefix('data:image/jpeg;base64,/9j/4')).toBe('/9j/4');
  });
  it('leaves bare base64 alone', () => {
    expect(stripDataUrlPrefix('/9j/4AAQ')).toBe('/9j/4AAQ');
  });
});

describe('fitWithin', () => {
  it('shrinks the long edge to the limit, keeping the aspect ratio', () => {
    expect(fitWithin(4032, 3024, 1600)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3024, 4032, 1600)).toEqual({ width: 1200, height: 1600 });
  });
  it('never enlarges', () => {
    expect(fitWithin(800, 600, 1600)).toEqual({ width: 800, height: 600 });
  });
  it('rejects unknown sizes', () => {
    expect(fitWithin(0, 600, 1600)).toEqual({ width: 0, height: 0 });
  });
});

describe('readImageAsBase64 (native)', () => {
  it('reads a data URI without touching the file system', async () => {
    await expect(readImageAsBase64('data:image/jpeg;base64,/9j/4AAQ')).resolves.toBe('/9j/4AAQ');
  });
});
