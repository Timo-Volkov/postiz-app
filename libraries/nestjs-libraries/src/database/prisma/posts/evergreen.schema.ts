import { z } from 'zod';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const ids = z.array(id).min(1).max(100).refine(a => new Set(a).size === a.length);
const date = z.string().datetime({offset:true});
export const queuePreview = z.object({postIds:ids}).strict();
export const queueApply = queuePreview.extend({changes:z.array(z.object({
  id, integrationId:id, expectedPublishDate:date, expectedUpdatedAt:date, date, kind:z.enum(['insert','shift'])
}).strict()).min(1).max(100)}).strict();
export const queueDefaults = z.object({evergreen:z.boolean()}).strict();
