import { distinctReporterCounts, withReporterCounts } from '../reportCounts';

describe('report counts for the admin queue', () => {
  const r = (reporter_id: string, post_id: string | null, comment_id: string | null = null) => ({
    reporter_id,
    post_id,
    comment_id,
  });

  it('counts DISTINCT reporters per post', () => {
    const counts = distinctReporterCounts([r('a', 'p1'), r('b', 'p1'), r('a', 'p1'), r('c', 'p2')]);
    expect(counts.get('post:p1')).toBe(2);
    expect(counts.get('post:p2')).toBe(1);
  });

  it('keeps posts and comments with the same id apart', () => {
    const counts = distinctReporterCounts([r('a', 'x'), r('b', null, 'x'), r('c', null, 'x')]);
    expect(counts.get('post:x')).toBe(1);
    expect(counts.get('comment:x')).toBe(2);
  });

  it('attaches the target count to every report row', () => {
    const out = withReporterCounts([r('a', 'p1'), r('b', 'p1'), r('c', null, 'c1')]);
    expect(out.map((x) => x.reporter_count)).toEqual([2, 2, 1]);
  });

  it('gives untargeted reports (user / AI message) a count of 1', () => {
    expect(withReporterCounts([r('a', null, null)])[0].reporter_count).toBe(1);
  });
});
