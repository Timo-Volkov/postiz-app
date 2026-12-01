import { campaignSchema, eventSchema, membershipSchema, eventSequence } from './campaign.schema';

describe('campaign validation', () => {
  it('creates default draft sequence and status', () => {
    const c = campaignSchema.parse({name:'Launch'});
    expect(c.status).toBe('planned');
    expect(c.sequence.map(e=>e.offsetDays)).toEqual([-14,-5,0,2]);
  });
  it('rejects reversed dates, unsafe URLs and duplicate entries', () => {
    expect(campaignSchema.safeParse({name:'Launch', startAt:'2026-12-10T12:00:00Z',endAt:'2026-12-01T12:00:00Z'}).success).toBe(false);
    expect(eventSchema.safeParse({title:'Launch',startAt:'2026-12-10T12:00:00Z',onlineUrl:'javascript:alert(1)'}).success).toBe(false);
    expect(campaignSchema.safeParse({name:'Launch',sequence:[{offsetDays:0,label:'Launch'},{offsetDays:0,label:'Launch'}]}).success).toBe(false);
    expect(membershipSchema.safeParse({campaignId:null,postIds:['p','p']}).success).toBe(false);
  });
  it('plans UTC-relative dates', () => {
    expect(eventSequence(new Date('2026-12-15T12:00:00Z'),[{offsetDays:-14,label:'Teaser'}])).toEqual([{offsetDays:-14,label:'Teaser',date:'2026-12-01T12:00:00.000Z'}]);
  });
});
