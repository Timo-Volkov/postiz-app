import { addCalendarReposts, editCalendarPlugs } from './calendar.bulk.settings';
import { calendarBulkSchema } from './calendar.bulk.schema';

const prefix = 'plug--x-repost-post-users--';
describe('calendar bulk settings', () => {
  it('unions target accounts without duplicates and preserves other settings and explicit zero delay', () => {
    const input = { [prefix+'active']: true, [prefix+'integrations']: [{id:'old'}],
      [prefix+'delay']: '0', globalPlugIds: ['p'], other: 'keep' };
    const result = addCalendarReposts(input, 'x', ['old','new'], -30);
    expect(result).toEqual({ ...input, [prefix+'mode']: 'repost', [prefix+'integrations']: [{id:'old'},{id:'new'}] });
    expect(input[prefix+'integrations']).toEqual([{id:'old'}]);
  });
  it('preserves active quote mode rather than replacing quotes', () => {
    expect(addCalendarReposts({[prefix+'active']:true,[prefix+'mode']:'quote'},'x',['new'],-30)).toBeNull();
  });
  it('uses the workspace delay for new reposts', () => {
    expect(addCalendarReposts({},'x',['new'],-30)?.[prefix+'delay']).toBe('-30');
    expect(addCalendarReposts({},'x',['new'],5)?.[prefix+'delay']).toBe('300000');
  });
  it('updates only explicit per-post plug selections', () => {
    expect(editCalendarPlugs({globalPlugIds:['old','keep'], unrelated:1},['keep','new'],['old']))
      .toEqual({globalPlugIds:['keep','new'], unrelated:1});
  });
  it('rejects duplicate posts, invalid dates, unknown actions and empty repost selections', () => {
    const post = {id:'p',expectedPublishDate:'2030-01-01T10:00:00.000Z'};
    const ok = {posts:[post], action:{kind:'draft'}};
    expect(calendarBulkSchema.safeParse(ok).success).toBe(true);
    expect(calendarBulkSchema.safeParse({...ok,posts:[post,post]}).success).toBe(false);
    expect(calendarBulkSchema.safeParse({...ok,posts:[{...post,expectedPublishDate:'yesterday'}]}).success).toBe(false);
    expect(calendarBulkSchema.safeParse({...ok,action:{kind:'republish'}}).success).toBe(false);
    expect(calendarBulkSchema.safeParse({...ok,action:{kind:'reposts',targets:[]}}).success).toBe(false);
  });
});
