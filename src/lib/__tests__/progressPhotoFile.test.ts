import { PROGRESS_PHOTO_DIR, isOwnedProgressPhoto, progressPhotoFileName } from '../progressPhotoFile';

describe('progressPhotoFile', () => {
  it('names copies with a safe, known extension', () => {
    expect(progressPhotoFileName('file:///cache/ImagePicker/abc.JPEG', 1, 'x/y')).toBe('photo-1-xy.jpg');
    expect(progressPhotoFileName('file:///cache/abc.heic?x=1', 2, 'r')).toBe('photo-2-r.heic');
    expect(progressPhotoFileName('content://media/external/images/9', 3, 'r')).toBe('photo-3-r.jpg');
  });

  it('only treats files in our own folder as ours', () => {
    const doc = 'file:///data/user/0/app/files/';
    expect(isOwnedProgressPhoto(`${doc}${PROGRESS_PHOTO_DIR}photo-1.jpg`, doc)).toBe(true);
    expect(isOwnedProgressPhoto('file:///cache/ImagePicker/abc.jpg', doc)).toBe(false);
    expect(isOwnedProgressPhoto(`${doc}other/photo.jpg`, doc)).toBe(false);
    expect(isOwnedProgressPhoto('data:image/jpeg;base64,AAAA', null)).toBe(false);
  });
});
