import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { campaignSchema, eventSchema, membershipSchema, eventRangeSchema,
  parseCampaignInput, sequenceSchema, eventSequence } from './campaign.schema';

type Db = Pick<PrismaClient, 'campaign' | 'campaignEvent' | 'campaignMembership' | 'post' | '$transaction'>;
export class CampaignStore {
  constructor(private readonly db: Db) {}

  list(orgId: string) {
    return this.db.campaign.findMany({ where: { organizationId: orgId }, orderBy: { updatedAt: 'desc' } });
  }
  async get(orgId: string, id: string) {
    const row = await this.db.campaign.findFirst({ where: { id, organizationId: orgId } });
    if (!row) throw new NotFoundException('Campaign not found');
    return row;
  }
  async detail(orgId: string, id: string) {
    const campaign = await this.get(orgId, id);
    const [events, posts] = await Promise.all([
      this.db.campaignEvent.findMany({ where: { organizationId: orgId, campaignId: id }, orderBy: { startAt: 'asc' } }),
      this.db.post.findMany({ where: { organizationId: orgId, deletedAt: null, parentPostId: null,
        campaignMembership: { campaignId: id } }, orderBy: { publishDate: 'asc' },
        select: { id: true, batchId: true, integrationId: true, state: true, publishDate: true, intervalInDays: true,
          releaseURL: true, content: true, integration: { select: { name: true, providerIdentifier: true } } } }),
    ]);
    const counts = posts.reduce<Record<string, number>>((acc, p) => {
      acc[p.state] = (acc[p.state] || 0) + 1; return acc;
    }, {});
    return { campaign, events, posts, counts };
  }
  async save(orgId: string, input: unknown, id?: string) {
    const data = parseCampaignInput(campaignSchema, input);
    const values = { ...data, startAt: data.startAt ? new Date(data.startAt) : null,
      endAt: data.endAt ? new Date(data.endAt) : null };
    if (!id) return this.db.campaign.create({ data: { ...values, organizationId: orgId } });
    await this.get(orgId, id);
    return this.db.campaign.update({ where: { id, organizationId: orgId }, data: values });
  }
  async remove(orgId: string, id: string) {
    // Deleting campaign metadata must never delete or republish posts.
    const result = await this.db.campaign.deleteMany({ where: { id, organizationId: orgId } });
    if (!result.count) throw new NotFoundException('Campaign not found');
    return { deleted: true };
  }
  events(orgId: string, input: unknown) {
    const range = parseCampaignInput(eventRangeSchema, input);
    return this.db.campaignEvent.findMany({ where: { organizationId: orgId,
      startAt: { lte: new Date(range.end) }, OR: [
        { endAt: { gte: new Date(range.start) } },
        { endAt: null, startAt: { gte: new Date(range.start) } },
      ] }, orderBy: { startAt: 'asc' } });
  }
  async getEvent(orgId: string, id: string) {
    const row = await this.db.campaignEvent.findFirst({ where: { id, organizationId: orgId } });
    if (!row) throw new NotFoundException('Event not found');
    return row;
  }
  async saveEvent(orgId: string, input: unknown, id?: string) {
    const data = parseCampaignInput(eventSchema, input);
    if (data.campaignId) await this.get(orgId, data.campaignId);
    const values = { ...data, startAt: new Date(data.startAt), endAt: data.endAt ? new Date(data.endAt) : null };
    if (!id) return this.db.campaignEvent.create({ data: { ...values, organizationId: orgId } });
    await this.getEvent(orgId, id);
    return this.db.campaignEvent.update({ where: { id, organizationId: orgId }, data: values });
  }
  async removeEvent(orgId: string, id: string) {
    const result = await this.db.campaignEvent.deleteMany({ where: { id, organizationId: orgId } });
    if (!result.count) throw new NotFoundException('Event not found');
    return { deleted: true };
  }
  async assign(orgId: string, input: unknown) {
    const { campaignId, postIds } = parseCampaignInput(membershipSchema, input);
    return this.db.$transaction(async tx => {
      if (campaignId && !await tx.campaign.findFirst({ where: { id: campaignId, organizationId: orgId } }))
        throw new NotFoundException('Campaign not found');
      const posts = await tx.post.findMany({ where: { id: { in: postIds }, organizationId: orgId,
        deletedAt: null, parentPostId: null }, select: { id: true } });
      if (posts.length !== postIds.length) throw new BadRequestException('Unknown or invalid root post');
      if (!campaignId) await tx.campaignMembership.deleteMany({ where: { postId: { in: postIds } } });
      else for (const postId of postIds) await tx.campaignMembership.upsert({ where: { postId },
        create: { postId, campaignId }, update: { campaignId } });
      return { postIds, campaignId };
    });
  }
  hasSequence(sequenceKey: string) {
    return this.db.campaignMembership.findUnique({ where: { sequenceKey }, select: { postId: true } });
  }
  async plan(orgId: string, eventId: string) {
    const event = await this.getEvent(orgId, eventId);
    if (!event.campaignId) throw new BadRequestException('Assign the event to a campaign first');
    const campaign = await this.get(orgId, event.campaignId);
    const sequence = parseCampaignInput(sequenceSchema, campaign.sequence);
    return { event, campaignId: campaign.id, drafts: eventSequence(event.startAt, sequence) };
  }
}
