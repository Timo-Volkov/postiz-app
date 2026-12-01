import { z } from 'zod';
import { BadRequestException } from '@nestjs/common';

const id = z.string().trim().min(1).max(128);
const text = (max: number) => z.string().trim().max(max);
const date = z.string().datetime({ offset: true });
const url = z.string().max(2048).url().refine(v => /^https?:\/\//i.test(v));
const range = (v: { startAt?: string | null; endAt?: string | null }) =>
  !v.startAt || !v.endAt || Date.parse(v.endAt) >= Date.parse(v.startAt);
export const sequenceSchema = z.array(z.object({
  offsetDays: z.number().int().min(-365).max(365),
  label: text(200).min(1),
}).strict()).max(30).refine(v => new Set(v.map(e => JSON.stringify([e.offsetDays, e.label]))).size === v.length, 'Duplicate sequence entry');
export const campaignSchema = z.object({
  name: text(200).min(1),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).default('#808080'),
  description: text(10000).default(''),
  instructions: text(20000).default(''),
  startAt: date.nullable().default(null),
  endAt: date.nullable().default(null),
  status: z.enum(['planned', 'active', 'done']).default('planned'),
  links: z.array(z.object({ label: text(200).min(1), url }).strict()).max(30).default([]),
  sequence: sequenceSchema.default([
    { offsetDays: -14, label: 'Teaser' }, { offsetDays: -5, label: 'Reminder' },
    { offsetDays: 0, label: 'Event day' }, { offsetDays: 2, label: 'Follow-up' },
  ]),
}).strict().refine(range, 'End must not precede start');
export const eventSchema = z.object({
  campaignId: id.nullable().default(null),
  title: text(200).min(1),
  startAt: date,
  endAt: date.nullable().default(null),
  location: text(1000).default(''),
  onlineUrl: url.nullable().default(null),
  registrationUrl: url.nullable().default(null),
  replayUrl: url.nullable().default(null),
}).strict().refine(range, 'End must not precede start');
export const membershipSchema = z.object({
  campaignId: id.nullable(),
  postIds: z.array(id).min(1).max(100).refine(v => new Set(v).size === v.length),
}).strict();
export const sequenceGenerateSchema = z.object({
  integrationIds: z.array(id).min(1).max(100).refine(v => new Set(v).size === v.length),
  expectedStartAt: date,
}).strict();
export const eventRangeSchema = z.object({ start: date, end: date }).strict()
  .refine(v => Date.parse(v.end) >= Date.parse(v.start), 'Invalid date range');
// The backend compiles with strictNullChecks off, so Zod infers every field as
// optional. These schemas have no optional fields, so a parsed value is complete.
type Complete<T> = T extends (infer U)[] ? Complete<U>[] :
  T extends object ? { [K in keyof T]-?: Complete<T[K]> } : T;
export function parseCampaignInput<T extends z.ZodTypeAny>(schema: T, input: unknown): Complete<z.output<T>> {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException(result.error.issues.map(i => i.message).join('; '));
  return result.data;
}
export function eventSequence(startAt: Date, entries: z.infer<typeof sequenceSchema>) {
  return entries.map(e => ({ label: e.label, offsetDays: e.offsetDays,
    date: new Date(startAt.getTime() + e.offsetDays * 86400000).toISOString() }));
}
