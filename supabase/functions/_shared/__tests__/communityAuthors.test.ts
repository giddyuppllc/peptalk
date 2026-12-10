import { attachMaskedAuthors } from '../communityAuthors';

const VIEWER = 'viewer-1';
const OTHER = 'other-2';

describe('attachMaskedAuthors', () => {
  it('names the author of a public post', () => {
    const out = attachMaskedAuthors(
      [{ id: 'p1', title: 't' }],
      [{ id: 'p1', user_id: OTHER, is_anonymous: false }],
      VIEWER,
    );
    expect(out).toEqual([{ id: 'p1', title: 't', user_id: OTHER }]);
  });

  it("never returns another user's id for an anonymous post", () => {
    const out = attachMaskedAuthors(
      [{ id: 'p1' }],
      [{ id: 'p1', user_id: OTHER, is_anonymous: true }],
      VIEWER,
    );
    expect(out[0].user_id).toBeNull();
  });

  it('returns the author their own anonymous post (edit/delete affordances)', () => {
    const out = attachMaskedAuthors(
      [{ id: 'p1' }],
      [{ id: 'p1', user_id: VIEWER, is_anonymous: true }],
      VIEWER,
    );
    expect(out[0].user_id).toBe(VIEWER);
  });

  it('fails closed (null author) when the lookup has no row for a post', () => {
    const out = attachMaskedAuthors([{ id: 'p1' }, { id: 'p2' }], [], VIEWER);
    expect(out.map((r) => r.user_id)).toEqual([null, null]);
  });

  it('keeps row order and ignores author rows for posts not in the result', () => {
    const out = attachMaskedAuthors(
      [{ id: 'b' }, { id: 'a' }],
      [
        { id: 'a', user_id: 'ua', is_anonymous: false },
        { id: 'zz', user_id: 'uz', is_anonymous: false },
        { id: 'b', user_id: 'ub', is_anonymous: false },
      ],
      VIEWER,
    );
    expect(out.map((r) => [r.id, r.user_id])).toEqual([
      ['b', 'ub'],
      ['a', 'ua'],
    ]);
  });

  it('does not trust a user_id already present on the input row', () => {
    const out = attachMaskedAuthors(
      [{ id: 'p1', user_id: OTHER } as { id: string; user_id: string }],
      [{ id: 'p1', user_id: OTHER, is_anonymous: true }],
      VIEWER,
    );
    expect(out[0].user_id).toBeNull();
  });
});
