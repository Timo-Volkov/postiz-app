import { Injectable } from '@nestjs/common';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';

@Injectable()
export class DefaultDelayTool implements AgentToolInterface {
  constructor(private _organizationService: OrganizationService) {}
  name = 'defaultDelayTool';
  optionalOnSelfHosted = true;
  run() {
    return createTool({
      id: this.name,
      mcp: { annotations: { title: 'Get workspace default delay', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      description: 'Read the workspace default engagement/comment delay in minutes (-30 or -60 are random modes).',
      inputSchema: z.object({}),
      outputSchema: z.object({ output: z.object({ defaultDelay: z.number() }) }),
      execute: async (input, context) => {
        checkAuth(input, context);
        const org = JSON.parse((context?.requestContext as any)?.get('organization') as string);
        return { output: await this._organizationService.getDefaultDelay(org.id) };
      },
    });
  }
}
