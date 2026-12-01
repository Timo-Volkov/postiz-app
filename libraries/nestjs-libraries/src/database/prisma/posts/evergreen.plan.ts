// UTC minute offsets are the same storage format used by Integration.postingTimes.
export const DAY = 86400000;
export const LEAD = 10 * 60000;
export const LIMIT = 100;
export type QueuePost = {
  id: string; integrationId: string; publishDate: Date; updatedAt: Date;
  state: string; evergreen: boolean; intervalInDays: number | null;
  releaseId: string | null; releaseURL: string | null;
  campaignMembership: { campaignId: string } | null;
};
export type QueueChange = { id: string; integrationId: string; expectedPublishDate: string; expectedUpdatedAt: string; date: string; kind: 'insert' | 'shift' };
export function slotMinutes(raw: string): number[] {
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || !values.length || values.some(v => !Number.isInteger(v?.time) || Math.abs(v.time) >= 1440)) throw new Error('Invalid or missing posting times');
  return [...new Set<number>(values.map(v => (v.time + 1440) % 1440))].sort((a,b) => a-b);
}
export function planQueue(posts: QueuePost[], selected: Set<string>, times: number[], now: number, end: number): QueueChange[] {
  const inserts = posts.filter(p => selected.has(p.id));
  if (!inserts.length) return [];
  const min = Math.min(...inserts.map(p => +p.publishDate));
  const movable = (p: QueuePost) => p.state === 'QUEUE' && p.evergreen && !p.campaignMembership && !p.intervalInDays && !p.releaseId && !p.releaseURL && +p.publishDate > now + LEAD;
  const occupied = new Set<number>();
  const flexible: QueuePost[] = [];
  const minute = (v: number) => Math.floor(v / 60000) * 60000;
  for (const p of posts) {
    if (selected.has(p.id)) continue;
    if (p.state === 'DRAFT') continue;
    if (movable(p) && +p.publishDate >= min) { flexible.push(p); continue; }
    let t = minute(+p.publishDate);
    if (p.intervalInDays && p.intervalInDays > 0) {
      const step = p.intervalInDays * DAY;
      if (t < min) t += Math.ceil((min - t) / step) * step;
      for (; t <= end; t += step) occupied.add(t);
    } else if (t >= min && t <= end) occupied.add(t);
  }
  const change = (p: QueuePost, date: number, kind: QueueChange['kind']): QueueChange => ({
    id:p.id, integrationId:p.integrationId, expectedPublishDate:p.publishDate.toISOString(),
    expectedUpdatedAt:p.updatedAt.toISOString(), date:new Date(date).toISOString(), kind,
  });
  const result: QueueChange[] = [];
  for (const p of inserts) {
    const t = +p.publishDate;
    if (p.state !== 'DRAFT' || p.intervalInDays || p.releaseId || p.releaseURL || t <= now + LEAD || t > end || t % 60000 || !times.includes((t % DAY)/60000)) throw new Error('Select future, non-recurring drafts at configured posting slots (at least 10 minutes away)');
    if (occupied.has(t)) throw new Error('A fixed post or another selected draft occupies a requested slot');
    occupied.add(t);
    result.push(change(p,t,'insert'));
  }
  flexible.sort((a,b) => +a.publishDate - +b.publishDate || a.id.localeCompare(b.id));
  const slots: number[] = [];
  for (let day = Math.floor(min/DAY)*DAY; day <= end; day += DAY)
    for (const time of times) { const t = day + time*60000; if (t >= min && t <= end) slots.push(t); }
  let cursor = 0, last = -Infinity, shifted = false;
  for (const p of flexible) {
    const original = +p.publishDate;
    if (!occupied.has(minute(original)) && (!shifted || original > last)) {
      occupied.add(minute(original)); last = original; continue;
    }
    shifted = true;
    while (cursor < slots.length && (slots[cursor] <= original || slots[cursor] <= last || occupied.has(slots[cursor]))) cursor++;
    if (cursor === slots.length) throw new Error('No free posting slot within the planning horizon');
    const destination = slots[cursor++];
    occupied.add(destination); last = destination;
    result.push(change(p,destination,'shift'));
    if (result.length > LIMIT) throw new Error('Plan exceeds 100 posts; no changes made');
  }
  return result.sort((a,b) => a.id.localeCompare(b.id));
}
