import { z } from 'zod';

export const reschedulePostsSchema = z.object({
  moves: z.array(z.object({
    id: z.string().min(1),
    expectedPublishDate: z.string().datetime({ offset: true }),
    date: z.string().datetime({ offset: true }),
  }).strict()).min(1).max(100),
}).strict();

