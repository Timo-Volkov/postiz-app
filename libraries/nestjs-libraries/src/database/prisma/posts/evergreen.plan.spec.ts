import { planQueue, slotMinutes, QueuePost, DAY } from './evergreen.plan';
const day = Date.UTC(2030,0,1);
const time = (slot:number) => day+slot*60000;
const row = (id:string,slot:number,extra:Partial<QueuePost>={}):QueuePost => ({
 id,integrationId:'account',publishDate:new Date(time(slot)),updatedAt:new Date(day-DAY),state:'QUEUE',evergreen:true,
 intervalInDays:null,releaseId:null,releaseURL:null,campaignMembership:null,...extra
});
const draft = (id:string,slot:number)=>row(id,slot,{state:'DRAFT'});
const plan = (posts:QueuePost[],ids=['launch'],times=[480,600,720],end=day+3*DAY)=>planQueue(posts,new Set(ids),times,day,end);
describe('evergreen queue',()=>{
 it('uses configured slots and shifts the chain, preserving order across midnight',()=>{
   const result=plan([row('a',480),row('b',600),row('c',720),draft('launch',480)]);
   expect(Object.fromEntries(result.map(c=>[c.id,Date.parse(c.date)]))).toEqual({launch:time(480),a:time(600),b:time(720),c:time(480)+DAY});
 });
 it('skips a protected slot and leaves other drafts alone',()=>{
   const result=plan([row('a',480),row('b',600,{evergreen:false}),draft('other',720),draft('launch',480)]);
   expect(result.find(c=>c.id==='a')?.date).toBe(new Date(time(720)).toISOString());
   expect(result.map(c=>c.id)).not.toContain('b');
   expect(result.map(c=>c.id)).not.toContain('other');
 });
 it('rejects a fixed campaign collision even if its evergreen flag is set',()=>{
   expect(()=>plan([row('fixed',480,{campaignMembership:{campaignId:'c'}}),draft('launch',480)])).toThrow(/fixed/);
 });
 it('reserves recurring occurrences',()=>{
   expect(()=>plan([row('repeat',480-1440,{intervalInDays:1}),draft('launch',480)])).toThrow(/fixed/);
 });
 it('leaves a gap-filled queue unchanged and handles different account slot counts',()=>{
   expect(plan([row('a',720),draft('launch',480)]).map(c=>c.id)).toEqual(['launch']);
   const result=plan([row('a',480),draft('launch',480)],['launch'],[480]);
   expect(result.find(c=>c.id==='a')?.date).toBe(new Date(time(480)+DAY).toISOString());
 });
 it('rejects off-slot, duplicate, near-due or released drafts',()=>{
   expect(()=>plan([draft('launch',481)])).toThrow();
   expect(()=>plan([draft('launch',480),draft('second',480)],['launch','second'])).toThrow();
   expect(()=>plan([draft('launch',5)],['launch'],[5])).toThrow();
   expect(()=>plan([row('launch',480,{state:'DRAFT',releaseId:'already'})])).toThrow();
 });
 it('fails closed if the horizon runs out',()=>{
   expect(()=>plan([row('a',480),draft('launch',480)],['launch'],[480],time(480))).toThrow(/horizon/);
 });
 it('normalizes stored UTC minute offsets and rejects invalid settings',()=>{
   expect(slotMinutes('[{"time":-60},{"time":480},{"time":480}]')).toEqual([480,1380]);
   expect(()=>slotMinutes('[]')).toThrow();
   expect(()=>slotMinutes('[{"time":1.5}]')).toThrow();
 });
});
