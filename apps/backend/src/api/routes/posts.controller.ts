import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { calendarBulkSchema } from '@gitroom/nestjs-libraries/database/prisma/posts/calendar.bulk.schema';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization, User } from '@prisma/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { ApiTags } from '@nestjs/swagger';
import { GeneratorDto } from '@gitroom/nestjs-libraries/dtos/generator/generator.dto';
import { CreateGeneratedPostsDto } from '@gitroom/nestjs-libraries/dtos/generator/create.generated.posts.dto';
import { AgentGraphService } from '@gitroom/nestjs-libraries/agent/agent.graph.service';
import { Response } from 'express';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { ShortLinkService } from '@gitroom/nestjs-libraries/short-linking/short.link.service';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { PostValidationException } from '@gitroom/backend/api/routes/posts.validation.exception';
import {
  CreatePublicCommentDto,
  ResolveCommentDto,
} from '@gitroom/nestjs-libraries/dtos/comments/add.comment.dto';
import { RealIP } from 'nestjs-real-ip';

@ApiTags('Posts')
@Controller('/posts')
export class PostsController {
  constructor(
    private _postsService: PostsService,
    private _agentGraphService: AgentGraphService,
    private _shortLinkService: ShortLinkService
  ) {}


  @Get('/evergreen/rules')
  evergreenRules(@GetOrgFromRequest() org: Organization) { return this._postsService.evergreen.rules(org.id); }
  @Put('/evergreen/rules/:id')
  evergreenDefault(@GetOrgFromRequest() org: Organization,@Param('id') id:string,@Body() body:unknown) { return this._postsService.setEvergreenDefault(org.id,id,body); }
  @Post('/evergreen/preview')
  evergreenPreview(@GetOrgFromRequest() org: Organization,@Body() body:unknown) { return this._postsService.previewEvergreen(org.id,body); }
  @Post('/evergreen/apply')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  evergreenApply(@GetOrgFromRequest() org: Organization,@Body() body:unknown) { return this._postsService.applyEvergreen(org.id,body); }

  @Get('/campaigns')
  listCampaigns(@GetOrgFromRequest() org: Organization) {
    return this._postsService.campaigns.list(org.id);
  }

  @Get('/campaigns/:id')
  getCampaign(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._postsService.campaigns.detail(org.id, id);
  }

  @Post('/campaigns')
  createCampaign(@GetOrgFromRequest() org: Organization, @Body() body: unknown) {
    return this._postsService.campaigns.save(org.id, body);
  }

  @Put('/campaigns/:id')
  updateCampaign(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: unknown) {
    return this._postsService.campaigns.save(org.id, body, id);
  }

  @Delete('/campaigns/:id')
  deleteCampaign(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._postsService.campaigns.remove(org.id, id);
  }

  @Put('/campaign-memberships')
  assignCampaign(@GetOrgFromRequest() org: Organization, @Body() body: unknown) {
    return this._postsService.campaigns.assign(org.id, body);
  }

  @Get('/events')
  listCampaignEvents(@GetOrgFromRequest() org: Organization, @Query('start') start: string, @Query('end') end: string) {
    return this._postsService.campaigns.events(org.id, { start, end });
  }

  @Post('/events')
  createCampaignEvent(@GetOrgFromRequest() org: Organization, @Body() body: unknown) {
    return this._postsService.campaigns.saveEvent(org.id, body);
  }

  @Put('/events/:id')
  updateCampaignEvent(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: unknown) {
    return this._postsService.campaigns.saveEvent(org.id, body, id);
  }

  @Delete('/events/:id')
  deleteCampaignEvent(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._postsService.campaigns.removeEvent(org.id, id);
  }


  @Post('/campaigns/:id/bulk')
  campaignBulk(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: unknown) {
    return this._postsService.campaignBulk(org.id, id, body);
  }

  @Get('/campaigns/:id/analytics')
  campaignAnalytics(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Query('days') days: string) {
    return this._postsService.campaignAnalytics(org.id, id, Number(days || 30));
  }

  @Post('/events/:id/sequence')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  generateCampaignSequence(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: unknown) {
    return this._postsService.generateCampaignSequence(org.id, id, body, 'WEB');
  }

  @Get('/events/:id/sequence')
  planCampaignEvent(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._postsService.campaigns.plan(org.id, id);
  }

  @Get('/:id/statistics')
  async getStatistics(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.getStatistics(org.id, id);
  }

  @Get('/:id/missing')
  async getMissingContent(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.getMissingContent(org.id, id);
  }

  @Get('/:id/release-url')
  async getReleaseURL(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.getReleaseURL(org.id, id);
  }

  @Put('/:id/release-id')
  async updateReleaseId(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body('releaseId') releaseId: string
  ) {
    return this._postsService.updateReleaseId(org.id, id, releaseId);
  }

  @Post('/should-shortlink')
  async shouldShortlink(@Body() body: { messages: string[] }) {
    return { ask: this._shortLinkService.askShortLinkedin(body.messages) };
  }

  @Post('/:id/comments')
  async createComment(
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: CreatePublicCommentDto,
    @RealIP() ip: string
  ) {
    return this._postsService.createPublicComment(id, body, user.id, ip);
  }

  @Put('/comments/:commentId/resolve')
  async resolveComment(
    @GetOrgFromRequest() org: Organization,
    @Param('commentId') commentId: string,
    @Body() body: ResolveCommentDto
  ) {
    return this._postsService.resolveComment(org.id, commentId, body.resolved);
  }

  @Get('/tags')
  async getTags(@GetOrgFromRequest() org: Organization) {
    return { tags: await this._postsService.getTags(org.id) };
  }

  @Post('/tags')
  async createTag(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTagDto
  ) {
    return this._postsService.createTag(org.id, body);
  }

  @Put('/tags/:id')
  async editTag(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTagDto,
    @Param('id') id: string
  ) {
    return this._postsService.editTag(id, org.id, body);
  }

  @Delete('/tags/:id')
  async deleteTag(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.deleteTag(id, org.id);
  }

  @Get('/')
  async getPosts(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsDto
  ) {
    return this._postsService.getPostsMinified(org.id, query);
  }

  @Get('/find-slot')
  async findSlot(@GetOrgFromRequest() org: Organization) {
    return { date: await this._postsService.findFreeDateTime(org.id) };
  }

  @Get('/find-slot/:id')
  async findSlotIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id?: string
  ) {
    return { date: await this._postsService.findFreeDateTime(org.id, id) };
  }

  @Get('/list')
  async getPostsList(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsListDto
  ) {
    return this._postsService.getPostsList(org.id, query);
  }

  @Get('/old')
  oldPosts(
    @GetOrgFromRequest() org: Organization,
    @Query('date') date: string
  ) {
    return this._postsService.getOldPosts(org.id, date);
  }

  @Get('/group/:group/debug-export')
  async getPostGroupDebugExport(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('group') group: string
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Forbidden', 403);
    }
    return this._postsService.getPostGroupDebugExport(org.id, group);
  }

  @Get('/group/:group')
  getPostsByGroup(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    return this._postsService.getPostsByGroup(org.id, group);
  }

  @Get('/:id')
  getPost(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._postsService.getPost(org.id, id);
  }

  @Post('/valid')
  async validatePosts(
    @GetOrgFromRequest() org: Organization,
    @Body() rawBody: any
  ) {
    return this._postsService.validatePosts(org.id, rawBody?.posts || []);
  }

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async createPost(
    @GetOrgFromRequest() org: Organization,
    @Body() rawBody: any
  ) {
    // Server-side validation — never trust the client to have validated.
    const validation = await this._postsService.validatePosts(
      org.id,
      rawBody?.posts || []
    );

    const fail = (item: (typeof validation)[number], error: string) => {
      throw new PostValidationException({
        provider: item.identifier,
        name: item.name,
        error,
      });
    };

    for (const item of validation) {
      if (item.emptyContent) {
        fail(
          item,
          'Your post should have at least one character or one image.'
        );
      }
    }

    if (rawBody?.type !== 'draft') {
      for (const item of validation) {
        if (!item.valid) {
          fail(item, item.settingsError || 'Please fix your settings');
        }
        if (item.errors !== true) {
          fail(item, item.errors as string);
        }
        if (item.tooLong) {
          fail(item, 'post is too long, please fix it');
        }
      }
    }

    const body = await this._postsService.mapTypeToPost(rawBody, org.id);
    return this._postsService.createPost(org.id, body, 'WEB');
  }

  @Post('/generator/draft')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  generatePostsDraft(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateGeneratedPostsDto
  ) {
    return this._postsService.generatePostsDraft(org.id, body);
  }

  @Post('/generator')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async generatePosts(
    @GetOrgFromRequest() org: Organization,
    @Body() body: GeneratorDto,
    @Res({ passthrough: false }) res: Response
  ) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      for await (const event of this._agentGraphService.start(org.id, body)) {
        res.write(JSON.stringify(event) + '\n');
      }
    } catch (err) {
      // The stream has already started, so we cannot surface a normal HTTP
      // error here. Emit a final error event on the open stream instead, so the
      // client can stop and show the message rather than hang on a truncated
      // stream. HttpExceptions carry a curated, user-facing message (e.g. the
      // AI safety rejection); anything else gets a generic message.
      const message =
        err instanceof HttpException
          ? err.message
          : 'Something went wrong while generating your posts, please try again.';
      res.write(JSON.stringify({ name: 'error', error: true, message }) + '\n');
    }

    res.end();
  }

  @Delete('/:group')
  deletePost(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    return this._postsService.deletePost(org.id, group);
  }

  @Put('/calendar/bulk')
  async calendarBulk(@GetOrgFromRequest() org: Organization, @Body() rawBody: unknown) {
    const parsed = calendarBulkSchema.safeParse(rawBody);
    if (!parsed.success) throw new BadRequestException('Invalid calendar bulk request');
    return this._postsService.calendarBulk(org.id, parsed.data);
  }

  @Put('/:id/date')
  changeDate(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body('date') date: string,
    // 'update' is the safe default: clients that don't send an action must
    // never requeue (and thereby republish) a post by accident
    @Body('action') action: 'schedule' | 'update' = 'update',
    @Body('republish') republish = false,
    @Body('expectedPublishDate') expectedPublishDate?: string
  ) {
    return this._postsService.changeDate(org.id, id, date, action, republish, expectedPublishDate);
  }

  @Post('/separate-posts')
  async separatePosts(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { content: string; len: number }
  ) {
    return this._postsService.separatePosts(body.content, body.len);
  }
}
