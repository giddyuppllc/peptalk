import { communityImageKey } from '../uploadKey';

describe('communityImageKey', () => {
  const now = new Date('2026-12-10T08:00:00Z');
  const uuid = '0b7f6c1e-3a1d-4f37-9a52-1c6e2f6b9d10';

  it('builds kind/date/uuid.ext', () => {
    expect(communityImageKey('post', 'jpg', now, uuid)).toBe(`post/2026-12-10/${uuid}.jpg`);
  });

  it('has exactly three path segments -- no slot for a user id', () => {
    expect(communityImageKey('comment', 'png', now, uuid).split('/')).toHaveLength(3);
  });

  it('never contains anything but kind, date and the random id', () => {
    const key = communityImageKey('avatar', 'webp', now, uuid);
    const userId = '7d3c2b1a-0000-4000-8000-000000000001';
    expect(key).not.toContain(userId);
    expect(key.replace(uuid, '')).toBe('avatar/2026-12-10/.webp');
  });
});
