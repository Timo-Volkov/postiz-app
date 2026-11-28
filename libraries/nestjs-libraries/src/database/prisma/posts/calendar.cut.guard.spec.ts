import { canMoveCutPost } from './calendar.cut.guard';

describe('calendar cut/paste source guard', () => {
  const now = Date.parse('2030-01-01T10:00:00Z');
  const source = '2030-01-02T09:15:00Z';
  const destination = '2030-01-09T14:15:00Z';
  const post = { publishDate: new Date(source), state: 'QUEUE', intervalInDays: null, deletedAt: null };
  const allowed = (p: Parameters<typeof canMoveCutPost>[0], expected: unknown = source, date: unknown = destination, action = 'schedule', republish = false) =>
    canMoveCutPost(p, expected, date, action, republish, now);

  it('accepts a future queued post or draft at its original time', () => {
    expect(allowed(post)).toBe(true);
    expect(allowed({ ...post, state: 'DRAFT' })).toBe(true);
  });

  it('rejects reusing a clipboard after the post was moved', () => {
    expect(allowed({ ...post, publishDate: new Date(destination) })).toBe(false);
  });

  it('rejects published, failed, deleted and recurring posts', () => {
    expect(allowed({ ...post, state: 'PUBLISHED' })).toBe(false);
    expect(allowed({ ...post, state: 'ERROR' })).toBe(false);
    expect(allowed({ ...post, deletedAt: new Date(now) })).toBe(false);
    expect(allowed({ ...post, intervalInDays: 7 })).toBe(false);
    expect(allowed(null)).toBe(false);
  });

  it('rejects malformed, past and non-move requests', () => {
    expect(allowed(post, 'invalid')).toBe(false);
    expect(allowed(post, source, null)).toBe(false);
    expect(allowed(post, source, new Date(now).toISOString())).toBe(false);
    expect(allowed({ ...post, publishDate: new Date(now) }, new Date(now).toISOString())).toBe(false);
    expect(allowed(post, source, destination, 'schedule', true)).toBe(false);
    expect(allowed(post, source, destination, 'update')).toBe(false);
  });
});
