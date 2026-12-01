import { z } from 'zod';

const ids = z.array(z.string().min(1).max(128)).max(100).refine(
  (values) => new Set(values).size === values.length, 'Duplicate ID'
);
const date = z.string().datetime({ offset: true });
export const calendarBulkSchema = z.object({
  posts: z.array(z.object({ id: z.string().min(1).max(128), expectedPublishDate: date, date: date.optional() }).strict())
    .min(1).max(100).refine((posts) => new Set(posts.map((p) => p.id)).size === posts.length, 'Duplicate post'),
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('reschedule') }).strict(),
    z.object({ kind: z.literal('send') }).strict(),
    z.object({ kind: z.literal('draft') }).strict(),
    z.object({ kind: z.literal('flexibility'), evergreen: z.boolean() }).strict(),
    z.object({ kind: z.literal('schedule') }).strict(),
    z.object({ kind: z.literal('tags'), add: ids, remove: ids }).strict(),
    z.object({ kind: z.literal('reposts'), targets: ids.refine((values) => values.length > 0, 'Choose at least one account') }).strict(),
    z.object({ kind: z.literal('plugs'), add: ids, remove: ids }).strict(),
  ]),
}).strict();
export type CalendarBulkRequest = z.infer<typeof calendarBulkSchema>;
