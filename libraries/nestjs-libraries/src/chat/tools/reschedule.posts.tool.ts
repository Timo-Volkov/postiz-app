import { Injectable } from '@nestjs/common';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';

export const reschedulePostsSchema = z.object({
  moves: z.array(z.object({
    id: z.string().min(1),
    expectedPublishDate: z.string().datetime({ offset: true }),
    date: z.string().datetime({ offset: true }),
  }).strict()).min(1).max(100),
}).strict();

@Injectable()
export class ReschedulePostsTool implements AgentToolInterface {
  constructor(private _postsService: PostsService) {}
  name = 'reschedulePostsTool';
  run() {
    return createTool({
      id: this.name,
      mcp: { annotations: { title: 'Move scheduled posts', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } },
      description: 'Move existing future scheduled posts or drafts without duplicating them. Use the original publishDate from the post list as expectedPublishDate. For a group move, apply the same time delta to each date. If uncertain is returned, refresh the calendar before retrying; moved IDs already changed.',
      inputSchema: reschedulePostsSchema,
      outputSchema: z.object({ output: z.object({ moved: z.array(z.string()), uncertain: z.string().nullable(), notAttempted: z.array(z.string()) }) }),
      execute: async (input, context) => {
        checkAuth(input, context);
        const org = JSON.parse((context?.requestContext as any)?.get('organization') as string);
        return { output: await this._postsService.reschedulePosts(org.id, input.moves) };
      },
    });
  }
}
