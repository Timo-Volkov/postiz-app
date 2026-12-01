import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { DAY, LEAD, LIMIT, planQueue, slotMinutes, QueueChange } from './evergreen.plan';
type Client = Pick<PrismaClient, 'post' | 'integration' | '$transaction'>;
type Reader = Pick<PrismaClient, 'post' | 'integration'>;
export class EvergreenStore {
  constructor(private db: Client) {}
  async rules(org: string) {
    return this.db.integration.findMany({where:{organizationId:org,deletedAt:null},select:{id:true,name:true,providerIdentifier:true,postingTimes:true,defaultEvergreen:true}});
  }
  async setDefault(org: string, id: string, evergreen: boolean) {
    const r = await this.db.integration.updateMany({where:{id,organizationId:org,deletedAt:null},data:{defaultEvergreen:evergreen}});
    if (!r.count) throw new BadRequestException('Unknown account');
    return {id,evergreen};
  }
  private async plan(db: Reader, org: string, ids: string[]) {
    const now = Date.now(), end = now + 365*DAY;
    const roots = await db.post.findMany({where:{id:{in:ids},organizationId:org,deletedAt:null,parentPostId:null}});
    if (roots.length !== ids.length || roots.some(p => p.state !== 'DRAFT' || +p.publishDate <= now+LEAD || +p.publishDate > end))
      throw new BadRequestException('Select existing future drafts within one year');
    const channels = [...new Set(roots.map(p => p.integrationId))];
    const accounts = await db.integration.findMany({where:{id:{in:channels},organizationId:org,deletedAt:null,disabled:false,inBetweenSteps:false},select:{id:true,postingTimes:true}});
    if (accounts.length !== channels.length) throw new BadRequestException('Unavailable account');
    const start = new Date(Math.min(...roots.map(p => +p.publishDate)));
    const posts = await db.post.findMany({where:{
      organizationId:org, integrationId:{in:channels}, deletedAt:null,parentPostId:null,
      OR:[{id:{in:ids}},{state:{not:'DRAFT'}, OR:[{publishDate:{gte:start,lte:new Date(end)}},{intervalInDays:{gt:0},publishDate:{lte:new Date(end)}}]}]
    },select:{id:true,integrationId:true,publishDate:true,updatedAt:true,state:true,evergreen:true,intervalInDays:true,releaseId:true,releaseURL:true,campaignMembership:{select:{campaignId:true}}},take:20001});
    if (posts.length > 20000) throw new BadRequestException('Calendar too large for one preview');
    try {
      const selected = new Set(ids);
      const changes = accounts.flatMap(a => planQueue(posts.filter(p => p.integrationId===a.id),selected,slotMinutes(a.postingTimes),now,end)).sort((a,b)=>a.id.localeCompare(b.id));
      if (changes.length > LIMIT) throw new Error('Plan exceeds 100 posts');
      return {changes};
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  preview(org:string, ids:string[]) { return this.plan(this.db,org,ids); }
  async apply(org:string, ids:string[], approved:QueueChange[]) {
    return this.db.$transaction(async tx => {
      const {changes} = await this.plan(tx,org,ids);
      const exact = (a:QueueChange[]) => JSON.stringify(a.map(x=>[x.id,x.integrationId,x.expectedPublishDate,x.expectedUpdatedAt,x.date,x.kind]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
      if (exact(changes) !== exact(approved)) throw new ConflictException('Calendar changed; preview again');
      for (const c of changes) {
        const result = await tx.post.updateMany({where:{
          id:c.id,organizationId:org,integrationId:c.integrationId,deletedAt:null,parentPostId:null,
          state:c.kind==='insert'?'DRAFT':'QUEUE',updatedAt:new Date(c.expectedUpdatedAt),
          publishDate:{equals:new Date(c.expectedPublishDate),gt:new Date(Date.now()+LEAD)},
          releaseId:null,releaseURL:null,OR:[{intervalInDays:null},{intervalInDays:0}],
          ...(c.kind==='shift'?{evergreen:true,campaignMembership:{is:null}}:{})
        },data:{publishDate:new Date(c.date),state:'QUEUE',...(c.kind==='insert'?{evergreen:false}:{})}});
        if (result.count !== 1) throw new ConflictException('Post changed; preview again');
      }
      return changes;
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:30000});
  }
}
