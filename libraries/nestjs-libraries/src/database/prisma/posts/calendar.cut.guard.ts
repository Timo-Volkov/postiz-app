type CutSource = {
  publishDate: Date;
  state: string;
  parentPostId?: string | null;
  intervalInDays?: number | null;
  deletedAt?: Date | null;
};

// A stale clipboard must never requeue a post that has already changed or
// whose publishing time has arrived.
export function canMoveCutPost(
  post: CutSource | null,
  expectedPublishDate: unknown,
  date: unknown,
  action: string,
  republish: boolean,
  now = Date.now()
): boolean {
  const expected = typeof expectedPublishDate === 'string' ? Date.parse(expectedPublishDate) : NaN;
  const destination = typeof date === 'string' ? Date.parse(date) : NaN;
  return !!post && action === 'schedule' && !republish &&
    Number.isFinite(expected) && expected > now &&
    Number.isFinite(destination) && destination > now &&
    post.publishDate.getTime() === expected &&
    (post.state === 'QUEUE' || post.state === 'DRAFT') &&
    !post.intervalInDays && !post.deletedAt && !post.parentPostId;
}
