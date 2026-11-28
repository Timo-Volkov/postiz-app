import { Injectable } from '@nestjs/common';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';

@Injectable()
export class ListTagsTool implements AgentToolInterface {
  constructor(private _postsService: PostsService) {}
  name = 'listTagsTool';
  optionalOnSelfHosted = true;
  run() {
    return createTool({
      id: this.name,
      mcp: { annotations: { title: 'List workspace tags', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      description: 'List all existing workspace post tags. Use their IDs or exact names when creating posts.',
      inputSchema: z.object({}),
      outputSchema: z.object({ output: z.array(z.object({ id: z.string(), name: z.string(), color: z.string() })) }),
      execute: async (input, context) => {
        checkAuth(input, context);
        const org = JSON.parse((context?.requestContext as any)?.get('organization') as string);
        const tags = await this._postsService.getTags(org.id);
        return { output: tags.map(({ id, name, color }) => ({ id, name, color })) };
      },
    });
  }
}
