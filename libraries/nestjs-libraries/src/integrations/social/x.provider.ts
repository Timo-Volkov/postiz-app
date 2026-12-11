import { TweetV2, TwitterApi } from 'twitter-api-v2';
import { quoteLengthStatus } from '@gitroom/helpers/utils/repost.mode';
import { createHash, createHmac, randomBytes } from 'crypto';
import { parseFragment } from 'parse5';
import {
  AnalyticsData,
  AuthTokenDetails,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { lookup } from 'mime-types';
import sharp from 'sharp';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  stripQuery,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { Plug } from '@gitroom/helpers/decorators/plug.decorator';
import { Integration } from '@prisma/client';
import { timer } from '@gitroom/helpers/utils/timer';
import { PostPlug } from '@gitroom/helpers/decorators/post.plug';
import dayjs from 'dayjs';
import { uniqBy } from 'lodash';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { stripLinks as removeLinks } from '@gitroom/helpers/utils/strip.links';
import { XDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/x.dto';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { isAllowedUploadPath } from '@gitroom/helpers/utils/valid.url.path';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';

// OAuth 2.0 channels store their bearer token behind this prefix, OAuth 1.0a
// channels store `accessToken:accessSecret`: the stored token alone says how
// its requests are signed, whichever credentials the env holds today.
const OAUTH2_TOKEN_PREFIX = 'oauth2:';

// Travels through the workflow history between postPending, checkPostStatus
// and finalizePost - keep it small JSON (media ids and the tweet content).
type XPendingData = {
  message: string;
  settings: {
    who_can_reply_post?:
      | 'everyone'
      | 'following'
      | 'mentionedUsers'
      | 'subscribers'
      | 'verified';
    community?: string;
    made_with_ai?: boolean;
    paid_partnership?: boolean;
    post_type?: 'post' | 'article';
    article_title?: string;
    article_status?: 'draft' | 'published';
  };
  mediaIds: string[];
  // Article cover selected in the settings, uploaded separately from the post
  // media (which is embedded in the article body).
  coverMediaId?: string;
  // Pictures placed inside the article body, by their src.
  inlineMediaIds?: Record<string, string>;
  // Media still transcoding on X's side, waiting for STATUS = succeeded.
  processingIds: string[];
  // Arm -> confirm -> publish handshake (same as the Facebook story flow):
  // finalizePost arms without mutating, checkPostStatus witnesses, and only a
  // witnessed attempt runs the create - so a create that dies with an unknown
  // outcome is detected instead of run again (X has no idempotency key).
  attempting?: boolean;
  confirmed?: boolean;
};

@Rules(
  `X can have maximum 4 pictures, or maximum one video, it can also be without attachments, it can also be published as a long-form article (draft or published) when post_type is set to article, in an article pictures go inside the content as <img src="..."> where they should appear (the src must be a picture from the media library, upload it with uploadFromUrlTool first) ${
    process.env.STRIP_LINKS_FROM_X_POSTS
      ? 'do not add links, they will be stripped from the post'
      : ''
  }`
)
export class XProvider extends SocialAbstract implements SocialProvider {
  identifier = 'x';
  persistLegacyPublication = true;
  name = 'X';
  isBetweenSteps = false;
  // OAuth 2.0 only (OAuth 1.0a permissions come from the app settings).
  // like.read is for the plugs' liking users lookup, offline.access gives the
  // refresh token.
  scopes = [
    'tweet.read',
    'tweet.write',
    'users.read',
    'media.write',
    'like.read',
    'offline.access',
  ];
  // OAuth 2.0 access tokens expire after two hours, so one can expire between
  // the upload and the create; a rejected token on the create means nothing
  // was published, the activity refreshes it and creates again. finalizeArticle
  // never throws RefreshToken once its draft exists.
  refreshRepeat = true;
  // X rate limits are per user (300 posts / 3 hours), not per app, so the cap
  // only needs to keep bursts polite. With the pending flow the slot is held
  // for actual API work only (processing waits live in workflow timers), so a
  // single slot is no longer required - it would serialize every customer's
  // status checks behind uploads.
  override maxConcurrentJob = 10;
  toolTip =
    'You will be logged in into your current account, if you would like a different account, change it first on X';

  // The provider receives the rich HTML so articles keep their formatting;
  // regular tweets are stripped to plain text inside the provider.
  editor = 'html' as const;
  threadReplyDelay = 0;
  dto = XDto;

  maxLength(additionalSettings?: any, settings?: any) {
    // Articles are long-form content, the tweet character limit doesn't apply.
    if (settings?.post_type === 'article') {
      return 100000;
    }

    // Accepts either the parsed additionalSettings array (from validation) or a
    // plain boolean (legacy callers). "Verified" => premium => higher limit.
    const isTwitterPremium = Array.isArray(additionalSettings)
      ? !!additionalSettings.find((p: any) => p?.title === 'Verified')?.value
      : !!additionalSettings;
    return isTwitterPremium ? 4000 : 280;
  }

  // Article bodies hold pictures, tweets only take attachments.
  inlineImages(settings?: any) {
    return settings?.post_type === 'article';
  }

  // Articles keep their links and the sources of their pictures, links are
  // only stripped from tweets.
  stripLinks(settings?: any) {
    return (
      !!process.env.STRIP_LINKS_FROM_X_POSTS &&
      settings?.post_type !== 'article'
    );
  }

  // With `editor = 'html'` the activity hands the provider HTML (needed for
  // articles); everything that becomes a tweet has to be flattened back to the
  // plain text X expects - same output the old 'normal' editor produced.
  private toTweetText(message: string) {
    return stripHtmlValidation(
      'normal',
      message,
      true,
      false,
      !/<\/?[a-z][\s\S]*>/i.test(message)
    );
  }

  override async checkValidity(
    [firstPost, ...comments]: Array<{ path: string }[]>,
    settings: any
  ): Promise<string | true> {
    if (settings?.post_type !== 'article') {
      return true;
    }

    if (
      [...(firstPost || []), ...comments.flat()].some((m) =>
        hasExtension(m.path, 'mp4')
      )
    ) {
      return 'X articles only support images';
    }

    // Replies can only be attached to the seed post a published article
    // creates - a draft has no post to reply to.
    if (settings?.article_status !== 'published' && comments.length) {
      return 'A draft article cannot have thread replies, remove them or publish the article';
    }

    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    if (body.includes('credits-depleted') || body.includes('credits depleted') || body.includes('Payment Required')) {
      return { type: 'bad-body', value: 'X API credits are depleted. Top up the credits for the connected developer project, then retry this post.' };
    }
    if (body.includes('You are not permitted to perform this action')) {
      return {
        type: 'bad-body',
        value:
          'There is a problem posting, please edit your post and check character count and media attachments',
      };
    }
    if (body.includes('Service Unavailable')) {
      return {
        type: 'retry',
        value: 'X is currently unavailable, please try again later',
      };
    }
    if (body.includes('Too Many Requests')) {
      return {
        type: 'retry',
        value: 'X rate limit reached, please try again later',
      };
    }
    if (body.includes('maximum of one cashtag')) {
      return {
        type: 'bad-body',
        value: 'There can be maximum of one cashtag ($SYMBOL) per post',
      };
    }
    if (body.includes('maximum of 4 items')) {
      return {
        type: 'bad-body',
        value: 'There must be a maximum of 4 items per post',
      };
    }
    if (body.includes('Unsupported Authentication')) {
      return {
        type: 'refresh-token',
        value: 'X authentication has expired, please reconnect your account',
      };
    }

    if (body.includes('You are not allowed to create a Tweet')) {
      return {
        type: 'bad-body',
        value: 'You are not allowed to create a post with duplicate content',
      }
    }

    if (body.includes('usage-capped')) {
      return {
        type: 'bad-body',
        value: 'Posting failed - capped reached. Please try again later',
      };
    }

    if (body.includes('user-suspended')) {
      return {
        type: 'bad-body',
        value:
          'Your X account has been suspended, please reconnect with another account',
      };
    }
    if (body.includes('duplicate-rules')) {
      return {
        type: 'bad-body',
        value:
          'You have already posted this post, please wait before posting again',
      };
    }
    if (body.includes('Your account is not permitted to access this feature')) {
      return {
        type: 'bad-body',
        value:
          'X blocked your request',
      };
    }
    if (body.includes('The Tweet contains an invalid URL.')) {
      return {
        type: 'bad-body',
        value: 'The Tweet contains a URL that is not allowed on X',
      };
    }
    if (
      body.includes(
        'This user is not allowed to post a video longer than 2 minutes'
      )
    ) {
      return {
        type: 'bad-body',
        value:
          'The video you are trying to post is longer than 2 minutes, which is not allowed for this account',
      };
    }
    if (
      body.includes(
        'This user is not allowed to post a video longer than 10 minutes'
      )
    ) {
      return {
        type: 'bad-body',
        value:
          'The video you are trying to post is longer than 10 minutes, which is not allowed for this account',
      };
    }
    if (body.includes('Your account is temporarily locked')) {
      return {
        type: 'bad-body',
        value:
          'Your X account is temporarily locked, log in to x.com to unlock it and then try again',
      };
    }
    if (body.includes('Crypto addresses are prohibited')) {
      return {
        type: 'bad-body',
        value:
          'X does not allow crypto addresses in posts for the first 7 days after connecting the account',
      };
    }
    if (body.includes('Your media IDs are invalid')) {
      return {
        type: 'bad-body',
        value:
          'X rejected the attached media, please re-upload the media and try again',
      };
    }
    if (body.includes('not authorized to create or publish articles')) {
      return {
        type: 'bad-body',
        value: 'Publishing articles on X requires an X Premium subscription',
      };
    }
    if (body.includes('Please include either text or media in your Tweet')) {
      return {
        type: 'bad-body',
        value:
          'One of the posts in this thread has no text or media, please add some text or remove it',
      };
    }
    if (body.includes('"title":"Unauthorized"')) {
      return {
        type: 'refresh-token',
        value: 'X rejected the connected account, please reconnect your account',
      };
    }
    return undefined;
  }

  @Plug({
    identifier: 'x-autoRepostPost',
    title: 'Auto Repost Posts',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reached a certain number of likes, repost it to increase engagement (1 week old posts)',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
    ],
  })
  async autoRepostPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string }
  ) {
    const client = await this.getClient(integration.token);

    try {
      if (
        (await client.v2.tweetLikedBy(id)).meta.result_count >=
        +fields.likesAmount
      ) {
        await timer(2000);
        await client.v2.retweet(integration.internalId, id);
        return true;
      }
    } catch (err) {
      // plugs run hours after the post, when the token has usually expired
      this.throwIfTokenExpired(err, client);
      throw err;
    }

    return false;
  }

  @PostPlug({
    identifier: 'x-add-comment',
    title: 'Add comments by a different account',
    description: 'Schedule comments from other X accounts on your post',
    pickIntegration: ['x'],
    fields: [],
  })
  async addScheduledComment(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any
  ) {
    const text = typeof information?.comment === 'string' ? information.comment.trim() : '';
    const status = quoteLengthStatus(text, [{ identifier: 'x', additionalSettings: integration.additionalSettings }]);
    if (!text || !status.valid || !/^\d+$/.test(postId)) {
      throw new BadBody(this.identifier, '{}', Buffer.from('{}'), 'Invalid scheduled comment');
    }
    const client = await this.getClient(integration.token);
    // Follow the same link policy as normal X comments.
    const message = this.stripLinks() ? removeLinks(text) : text;
    if (!message.trim()) {
      throw new BadBody(this.identifier, '{}', Buffer.from('{}'), 'Scheduled comment is empty after link removal');
    }
    // A reply is a non-idempotent create. Never retry an ambiguous API result.
    try {
      await client.v2.tweet({ text: message, reply: { in_reply_to_tweet_id: postId } });
    } catch (err) {
      // An expired OAuth 2.0 token is rejected before anything is created:
      // the scheduled engagement loop refreshes it and runs the comment again.
      this.throwIfTokenExpired(err, client);
      throw new BadBody(this.identifier, '{}', Buffer.from('{}'), 'X comment could not be confirmed; check the account before retrying');
    }
  }

  @PostPlug({
    identifier: 'x-repost-post-users',
    title: 'Add Re-posters',
    description: 'Add accounts to repost your post',
    pickIntegration: ['x'],
    fields: [],
  })
  async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any
  ) {
    if (information?.mode === 'off' || information?.active === false) return;
    const client = await this.getClient(integration.token);
    if (information?.mode === 'quote') {
      const text = typeof information.quoteText === 'string' ? information.quoteText.trim() : '';
      if (!text) {
        throw new BadBody(this.identifier, '{}', Buffer.from('{}'), 'Quote text is required');
      }
      const status = quoteLengthStatus(text, [{ identifier: 'x', additionalSettings: integration.additionalSettings }]);
      if (!status.valid) {
        throw new BadBody(this.identifier, '{}', Buffer.from('{}'), `Quote text exceeds ${status.limit} characters`);
      }
      // Creating a quote is not idempotent. Do not retry an ambiguous API
      // failure as a normal repost or another create.
      try {
        await client.v2.tweet({ text, quote_tweet_id: postId });
      } catch (err) {
        this.throwIfTokenExpired(err, client);
        throw new BadBody(this.identifier, '{}', Buffer.from('{}'), 'X quote could not be confirmed; check the account before retrying');
      }
      return;
    }

    const {
      data: { id },
    } = await client.v2.me().catch((err) => {
      this.throwIfTokenExpired(err, client);
      throw err;
    });

    try {
      await client.v2.retweet(id, postId);
    } catch (err) {
      /** nothing **/
    }
  }

  @Plug({
    identifier: 'x-autoPlugPost',
    title: 'Auto plug post',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reached a certain number of likes, add another post to it so you followers get a notification about your promotion',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
      {
        name: 'post',
        type: 'richtext',
        placeholder: 'Post to plug',
        description: 'Message content to plug',
        validation: /^[\s\S]{3,}$/g,
      },
    ],
  })
  async autoPlugPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string; post: string }
  ) {
    const client = await this.getClient(integration.token);

    try {
      if (
        (await client.v2.tweetLikedBy(id)).meta.result_count >=
        +fields.likesAmount
      ) {
        await timer(2000);

        const plugText = stripHtmlValidation('normal', fields.post, true);
        await client.v2.tweet({
          text: this.stripLinks() ? removeLinks(plugText) : plugText,
          reply: { in_reply_to_tweet_id: id },
        });
        return true;
      }
    } catch (err) {
      this.throwIfTokenExpired(err, client);
      throw err;
    }

    return false;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    // OAuth 1.0a channels have no refresh token and their tokens don't
    // expire: an empty answer marks the channel for reconnect, like before.
    if (!refreshToken) {
      return {
        id: '',
        name: '',
        accessToken: '',
        refreshToken: '',
        expiresIn: 0,
        picture: '',
        username: '',
      };
    }

    // X refresh tokens are single-use, the new one is stored with the new
    // access token. The profile isn't looked up again: X bills every request
    // and the refresh keeps the stored name and picture.
    const { access_token, refresh_token, expires_in } = await this.oauth2Token({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    return {
      id: '',
      name: '',
      accessToken: OAUTH2_TOKEN_PREFIX + access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: '',
      username: '',
    };
  }

  // X apps created on or after December 1, 2026 can't use OAuth 1.0a, and
  // X schedules its retirement for every app on March 31, 2027: with an OAuth 2.0 client
  // configured, new connections use it.
  private useOAuth2() {
    return !!process.env.X_CLIENT_ID && !!process.env.X_CLIENT_SECRET;
  }

  private callbackUrl() {
    return (
      (process.env.X_URL || process.env.FRONTEND_URL) + `/integrations/social/x`
    );
  }

  private generatePKCE() {
    const codeVerifier = makeSecureId(64);
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    return { codeVerifier, codeChallenge };
  }

  // The token endpoint of a confidential client: authorization code and
  // refresh token grants, authenticated with the client id and secret.
  private async oauth2Token(params: Record<string, string>) {
    const response = await this.fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(
          `${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`
        ).toString('base64')}`,
      },
      body: new URLSearchParams(params),
    });

    const tokens = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope?: string;
    };

    // Without both tokens the channel would be stored as working and fail
    // later. The response is left out of the error, it may hold a token.
    if (!tokens?.access_token || !tokens?.refresh_token) {
      throw new BadBody(
        this.identifier,
        '{}',
        Buffer.from('{}'),
        'X did not return the access and refresh tokens, please connect the channel again'
      );
    }

    return tokens;
  }

  async generateAuthUrl() {
    if (this.useOAuth2()) {
      const state = makeSecureId(32);
      const { codeVerifier, codeChallenge } = this.generatePKCE();

      const url =
        `https://x.com/i/oauth2/authorize` +
        `?response_type=code` +
        `&client_id=${encodeURIComponent(process.env.X_CLIENT_ID!)}` +
        `&redirect_uri=${encodeURIComponent(this.callbackUrl())}` +
        `&scope=${encodeURIComponent(this.scopes.join(' '))}` +
        `&state=${state}` +
        `&code_challenge=${codeChallenge}` +
        `&code_challenge_method=S256`;

      return {
        url,
        codeVerifier,
        state,
      };
    }

    const client = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
    });
    const { url, oauth_token, oauth_token_secret } =
      await client.generateAuthLink(this.callbackUrl(), {
        authAccessType: 'write',
        linkMode: 'authenticate',
        forceLogin: false,
      });
    return {
      url,
      codeVerifier: oauth_token + ':' + oauth_token_secret,
      state: oauth_token,
    };
  }

  async authenticate(params: { code: string; codeVerifier: string }) {
    const { code, codeVerifier } = params;

    // The verifier says which flow generateAuthUrl started: OAuth 1.0a keeps
    // `oauth_token:oauth_token_secret`, a PKCE verifier has no colon.
    const { accessToken, client, refreshToken, expiresIn, scopes } =
      codeVerifier.includes(':')
        ? await this.authenticateOAuth1(code, codeVerifier)
        : await this.authenticateOAuth2(code, codeVerifier);

    const {
      data: { username, verified, profile_image_url, name, id },
    } = await client.v2.me({
      'user.fields': [
        'username',
        'verified',
        'verified_type',
        'profile_image_url',
        'name',
      ],
    });

    return {
      id: String(id),
      accessToken,
      name,
      refreshToken,
      expiresIn,
      picture: profile_image_url || '',
      username,
      ...(scopes ? { scopes } : {}),
      additionalSettings: [
        {
          title: 'Verified',
          description: 'Is this a verified user? (Premium)',
          type: 'checkbox' as const,
          value: verified,
        },
      ],
    };
  }

  private async authenticateOAuth1(code: string, codeVerifier: string) {
    const [oauth_token, oauth_token_secret] = codeVerifier.split(':');

    const startingClient = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken: oauth_token,
      accessSecret: oauth_token_secret,
    });

    const { accessToken, client, accessSecret } = await startingClient.login(
      code
    );

    return {
      accessToken: accessToken + ':' + accessSecret,
      client,
      refreshToken: '',
      expiresIn: 999999999,
      scopes: undefined as string[] | undefined,
    };
  }

  private async authenticateOAuth2(code: string, codeVerifier: string) {
    const { access_token, refresh_token, expires_in, scope } =
      await this.oauth2Token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.callbackUrl(),
        code_verifier: codeVerifier,
      });

    return {
      accessToken: OAUTH2_TOKEN_PREFIX + access_token,
      client: new TwitterApi(access_token),
      refreshToken: refresh_token,
      expiresIn: expires_in,
      scopes: scope ? scope.split(' ') : undefined,
    };
  }

  private oauth2Bearer(token: string) {
    return token.startsWith(OAUTH2_TOKEN_PREFIX)
      ? token.slice(OAUTH2_TOKEN_PREFIX.length)
      : undefined;
  }

  private async getClient(accessToken: string) {
    const bearer = this.oauth2Bearer(accessToken);
    if (bearer) {
      return new TwitterApi(bearer);
    }

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    return new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });
  }

  // Authorization header of the direct API calls (the ones that don't go
  // through twitter-api-v2), for either kind of stored token.
  private authorization(method: string, url: string, accessToken: string) {
    const bearer = this.oauth2Bearer(accessToken);
    if (bearer) {
      return `Bearer ${bearer}`;
    }

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    return this.signOAuth1(method, url, accessTokenSplit, accessSecretSplit);
  }

  // twitter-api-v2 throws ApiResponseError, which never passes through
  // this.fetch/handleErrors: a rejected token must still reach the caller as
  // RefreshToken instead of failing as a transient error.
  private throwIfTokenRejected(err: any) {
    const body = JSON.stringify(err?.data || {});
    if (
      err?.code === 401 ||
      this.handleErrors(body)?.type === 'refresh-token'
    ) {
      throw new RefreshToken(this.identifier, body, Buffer.from('{}'));
    }
  }

  // A plain 401 on an OAuth 2.0 client means its two-hour token expired:
  // RefreshToken makes the caller refresh it and repeat the call. OAuth 1.0a
  // tokens don't expire, their errors are classified like before.
  private throwIfTokenExpired(err: any, client: TwitterApi) {
    if (err?.code === 401 && client.getActiveTokens().type === 'oauth2') {
      throw new RefreshToken(
        this.identifier,
        JSON.stringify(err?.data || {}),
        Buffer.from('{}')
      );
    }
  }

  private signOAuth1(
    method: string,
    url: string,
    accessToken: string,
    accessSecret: string
  ): string {
    const pct = (s: string) =>
      encodeURIComponent(s)
        .replace(/!/g, '%21')
        .replace(/\*/g, '%2A')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');

    const params: Record<string, string> = {
      oauth_consumer_key: process.env.X_API_KEY!,
      oauth_nonce: randomBytes(16).toString('hex'),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: accessToken,
      oauth_version: '1.0',
    };

    const paramString = Object.keys(params)
      .sort()
      .map((k) => `${pct(k)}=${pct(params[k])}`)
      .join('&');

    const baseString = [
      method.toUpperCase(),
      pct(url.split('?')[0]),
      pct(paramString),
    ].join('&');

    const signingKey = `${pct(process.env.X_API_SECRET!)}&${pct(accessSecret)}`;
    params.oauth_signature = createHmac('sha1', signingKey)
      .update(baseString)
      .digest('base64');

    return (
      'OAuth ' +
      Object.keys(params)
        .sort()
        .map((k) => `${pct(k)}="${pct(params[k])}"`)
        .join(', ')
    );
  }

  // X's v2 chunked upload requires a Buffer per APPEND segment, so we read one
  // ranged chunk at a time (mediaChunk) instead of buffering the whole video.
  // 1MB is the exact chunk size client.v2.uploadMedia used in production, so
  // it is proven against X's APPEND limits; larger chunks are documented but
  // unproven here.
  private static readonly X_UPLOAD_CHUNK_SIZE = 1024 * 1024;

  private async uploadVideoInChunks(client: TwitterApi, path: string) {
    const totalBytes = await this.mediaSize(path, this.identifier);
    const mediaType = String(lookup(path) || 'video/mp4');

    // twitter-api-v2 is not this.fetch, so these legs record their own
    // heartbeat details - otherwise a stall here reports only the generic
    // "x: publish" stage marker set by the activity.
    setHeartbeatDetails(`x: upload initialize (${totalBytes} bytes)`);
    const init = await client.v2.post<{ data: { id: string } }>(
      'media/upload/initialize',
      {
        media_type: mediaType,
        total_bytes: totalBytes,
        media_category: 'tweet_video',
      }
    );
    const mediaId = init.data.id;

    const chunkSize = XProvider.X_UPLOAD_CHUNK_SIZE;
    const totalChunkCount = Math.ceil(totalBytes / chunkSize);
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, totalBytes) - 1;
      setHeartbeatDetails(
        `x: upload append ${i + 1}/${totalChunkCount} media=${mediaId}`
      );
      await client.v2.post(
        `media/upload/${mediaId}/append`,
        {
          segment_index: i,
          media: await this.mediaChunk(path, start, end, this.identifier),
        },
        { forceBodyMode: 'form-data' }
      );
    }

    setHeartbeatDetails(`x: upload finalize media=${mediaId}`);
    const finalize = await client.v2.post<{
      data: {
        id: string;
        processing_info?: { state: string; check_after_secs?: number };
      };
    }>(`media/upload/${mediaId}/finalize`);

    const processing = finalize.data.processing_info;

    // An explicit rejection right at finalize: the video will never process.
    if (processing?.state === 'failed') {
      throw new BadBody(
        this.identifier,
        JSON.stringify(processing),
        Buffer.from('{}'),
        `X failed to process the uploaded video${
          (processing as any)?.error?.message
            ? `: ${(processing as any).error.message}`
            : ''
        }`
      );
    }

    // Per the docs a missing processing_info means the media is ready to use;
    // anything else keeps transcoding asynchronously and must reach
    // `succeeded` before the media_id can be attached to a post.
    return {
      mediaId,
      processing: !!processing && processing.state !== 'succeeded',
    };
  }

  // Single STATUS read for a media_id, no loops and no timers - the polling
  // loop lives in the post workflow (checkPostStatus) or, for the legacy
  // paths, in waitForMediaProcessing.
  private async mediaProcessingStatus(client: TwitterApi, mediaId: string) {
    setHeartbeatDetails(`x: media status media=${mediaId}`);
    const status = await client.v2.get<{
      data: {
        processing_info?: {
          state: string;
          check_after_secs?: number;
          error?: { message?: string };
        };
      };
    }>('media/upload', { command: 'STATUS', media_id: mediaId });

    return status.data.processing_info;
  }

  // Blocking processing wait, used by the paths that still resolve everything
  // inside one activity (comments, and post() for pre-v1.0.6 workflows).
  private async waitForMediaProcessing(client: TwitterApi, mediaId: string) {
    // X drives the pace via check_after_secs; cap on accumulated wait time
    // (long videos can legitimately process for many minutes) instead of an
    // attempt count, but never poll forever.
    let waitedMs = 0;
    const maxWaitMs = 7 * 60 * 1000;
    // An OAuth 2.0 token can expire during the wait; nothing is created yet,
    // so the caller refreshes it and runs the comment again.
    const status = () =>
      this.mediaProcessingStatus(client, mediaId).catch((err) => {
        this.throwIfTokenExpired(err, client);
        throw err;
      });
    let processing = await status();

    while (processing && processing.state !== 'succeeded') {
      if (processing.state === 'failed' || waitedMs >= maxWaitMs) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(processing),
          Buffer.from('{}'),
          `X failed to process the uploaded video${
            processing?.error?.message ? `: ${processing.error.message}` : ''
          }`
        );
      }

      const waitMs = (processing.check_after_secs || 1) * 1000;
      await timer(waitMs);
      waitedMs += waitMs;
      processing = await status();
    }
  }

  // With ten X activities running concurrently (maxConcurrentJob), a user
  // publishing several posts at the same minute can 429 on the upload
  // endpoints; twitter-api-v2 errors never pass through this.fetch's backoff,
  // so retry them here instead of hard-failing the post. Nothing is published
  // at upload time, so a retried upload can never duplicate a post.
  private async uploadWithRateLimitRetry<T>(
    client: TwitterApi,
    func: () => Promise<T>,
    totalRetries = 0
  ): Promise<T> {
    try {
      return await func();
    } catch (err: any) {
      if (totalRetries <= 2 && (err?.code === 429 || err?.rateLimitError)) {
        await timer(5000 * (totalRetries + 1));
        return this.uploadWithRateLimitRetry(client, func, totalRetries + 1);
      }

      // the upload is the first call of a media post, often made after the
      // two-hour OAuth 2.0 token expired
      this.throwIfTokenExpired(err, client);
      throw err;
    }
  }

  private async uploadImage(
    client: TwitterApi,
    path: string,
    asArticleImage: boolean
  ) {
    const input = Buffer.from(await this.readOrFetch(path));
    const metadata = await sharp(input, { animated: true }).metadata();
    const animated = !asArticleImage && metadata.format === 'gif';
    const image = sharp(input, { animated }).rotate().resize({
      width: 1000,
      withoutEnlargement: true,
    });
    const buffer = await (animated ? image.gif() : image.jpeg()).toBuffer();
    return client.v2.uploadMedia(buffer, {
      media_type: animated ? 'image/gif' : 'image/jpeg',
      ...(asArticleImage ? { media_category: 'tweet_image' as const } : {}),
    });
  }

  private async uploadMediaEntries(
    client: TwitterApi,
    postDetails: PostDetails<any>[],
    asArticleImage = false
  ) {
    // Media is uploaded sequentially on purpose: uploading everything with
    // Promise.all holds every file in memory at the same time.
    const media = {} as Record<string, string[]>;
    const processingIds: string[] = [];
    for (const p of postDetails) {
      for (const m of p?.media || []) {
        setHeartbeatDetails(`x: upload media ${stripQuery(m.path)}`);
        const uploaded = await this.runInConcurrent(
          async () =>
            hasExtension(m.path, 'mp4')
              ? this.uploadWithRateLimitRetry(client, () =>
                  this.uploadVideoInChunks(client, m.path)
                )
              : {
                  mediaId: await this.uploadWithRateLimitRetry(client, () =>
                    this.uploadImage(client, m.path, asArticleImage)
                  ),
                  processing: false,
                },
          true
        );

        if (!uploaded?.mediaId) {
          continue;
        }

        media[p.id] = media[p.id] || [];
        media[p.id].push(uploaded.mediaId);

        if (uploaded.processing) {
          processingIds.push(uploaded.mediaId);
        }
      }
    }

    return { media, processingIds };
  }

  // Legacy blocking upload (comments, and pre-v1.0.6 workflows through
  // post()): waits for the processing inside the activity like before.
  private async uploadMedia(
    client: TwitterApi,
    postDetails: PostDetails<any>[]
  ) {
    const { media, processingIds } = await this.uploadMediaEntries(
      client,
      postDetails
    );

    for (const mediaId of processingIds) {
      await this.waitForMediaProcessing(client, mediaId);
    }

    return media;
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
      made_with_ai?: boolean;
      paid_partnership?: boolean;
      post_type?: 'post' | 'article';
      article_title?: string;
      article_status?: 'draft' | 'published';
      article_cover?: { id: string; path: string };
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const client = await this.getClient(accessToken);
    const [firstPost] = postDetails;
    const isArticle = firstPost?.settings?.post_type === 'article';

    // Upload the media now; the transcoding wait moves to checkPostStatus and
    // the tweet itself is only created by finalizePost, so nothing here is
    // irreversible - a failure leaves only orphaned media.
    const { media, processingIds } = await this.uploadMediaEntries(
      client,
      [firstPost],
      isArticle
    );

    // The article cover is picked in the settings, separate from the post
    // media (which is embedded in the article body).
    const coverPath = isArticle
      ? firstPost?.settings?.article_cover?.path
      : undefined;
    const coverMediaId = coverPath
      ? (
          await this.uploadMediaEntries(
            client,
            [{ id: 'article-cover', media: [{ path: coverPath }] } as any],
            true
          )
        ).media['article-cover']?.[0]
      : undefined;

    // Pictures placed in the article body are uploaded the same way and take
    // the place of their <img> in finalizeArticle.
    const inlineImages = isArticle
      ? [...new Set(this.articleImages(parseFragment(firstPost.message)))]
      : [];
    const { media: inlineMedia } = await this.uploadMediaEntries(
      client,
      inlineImages.map(
        (path, index) => ({ id: String(index), media: [{ path }] } as any)
      ),
      true
    );

    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          // Articles keep the HTML (converted to Draft.js in finalizePost),
          // tweets are flattened to plain text.
          message: isArticle
            ? firstPost.message
            : this.toTweetText(firstPost.message),
          settings: {
            who_can_reply_post: firstPost?.settings?.who_can_reply_post,
            community: firstPost?.settings?.community,
            made_with_ai: firstPost?.settings?.made_with_ai,
            paid_partnership: firstPost?.settings?.paid_partnership,
            post_type: firstPost?.settings?.post_type,
            article_title: firstPost?.settings?.article_title,
            article_status: firstPost?.settings?.article_status,
          },
          mediaIds: (media[firstPost.id] || []).filter((f) => f),
          ...(coverMediaId ? { coverMediaId } : {}),
          ...(inlineImages.length
            ? {
                inlineMediaIds: Object.fromEntries(
                  inlineImages.map((path, index) => [
                    path,
                    inlineMedia[String(index)]?.[0],
                  ])
                ),
              }
            : {}),
          processingIds,
        } as XPendingData,
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // A confirmed create attempt died without reporting its result: X gives
    // no cheap way to ask whether that tweet was created, so never run the
    // create again - stop with an explicit warning instead.
    if (pendingData.attempting && pendingData.confirmed) {
      throw new BadBody(
        this.identifier,
        '{}',
        Buffer.from('{}'),
        'X may have already published this post, please check your account before posting again to avoid duplicates'
      );
    }

    const client = await this.getClient(accessToken);

    // Check every media still transcoding; keep the ones not succeeded yet.
    const stillProcessing: string[] = [];
    for (const mediaId of pendingData.processingIds || []) {
      let processing:
        | { state: string; check_after_secs?: number; error?: { message?: string } }
        | undefined;
      try {
        processing = await this.mediaProcessingStatus(client, mediaId);
      } catch (err: any) {
        // Classify the twitter-api-v2 error here so revoked tokens and
        // suspended accounts fail properly instead of burning the whole check
        // budget as "transient".
        this.throwIfTokenRejected(err);

        const body = JSON.stringify(err?.data || {});
        const handleError = this.handleErrors(body);

        if (handleError?.type === 'bad-body') {
          throw new BadBody(
            this.identifier,
            body,
            Buffer.from('{}'),
            handleError.value
          );
        }

        // Transient status-check error: the media may finish transcoding just
        // fine, keep polling - if X stays broken the workflow exhausts its
        // checks and warns the user properly.
        return { status: 'pending', pendingData };
      }

      if (processing?.state === 'failed') {
        throw new BadBody(
          this.identifier,
          JSON.stringify(processing),
          Buffer.from('{}'),
          `X failed to process the uploaded video${
            processing?.error?.message ? `: ${processing.error.message}` : ''
          }`
        );
      }

      // A missing processing_info means the media is ready to use.
      if (processing && processing.state !== 'succeeded') {
        stillProcessing.push(mediaId);
      }
    }

    if (stillProcessing.length) {
      return {
        status: 'pending',
        pendingData: { ...pendingData, processingIds: stillProcessing },
      };
    }

    // witness the armed create so finalizePost knows the attempt is uniquely
    // accounted for before it mutates anything
    if (pendingData.attempting && !pendingData.confirmed) {
      return {
        status: 'ready',
        pendingData: { ...pendingData, processingIds: [], confirmed: true },
      };
    }

    return {
      status: 'ready',
      pendingData: { ...pendingData, processingIds: [] },
    };
  }

  // Pictures of the article body at any depth. Only http(s) files from where
  // uploads are allowed are kept: anything else would be read from the disk or
  // fetched from an arbitrary site when it's uploaded to X.
  private articleImages(node: any): string[] {
    if (node.nodeName === 'img') {
      const src =
        (node.attrs || []).find((a: any) => a.name === 'src')?.value || '';
      return /^https?:\/\//i.test(src) && isAllowedUploadPath(src) ? [src] : [];
    }

    return (node.childNodes || []).flatMap((child: any) =>
      this.articleImages(child)
    );
  }

  // Converts the editor HTML (already sanitized by stripHtmlValidation's
  // 'html' mode - only p, h1-h3, ul, li, strong, u, a and img survive) into
  // the content_state the X Articles API expects. Pictures in the body become
  // atomic image blocks where they are, the post media is appended at the end
  // (the cover travels separately).
  // X's schema is a snake_case Draft.js dialect with additionalProperties
  // disallowed: blocks only accept key/text/type/data/entity_ranges/
  // inline_style_ranges (no depth).
  private articleContentState(
    html: string,
    embeddedMediaIds: string[],
    inlineMediaIds: Record<string, string> = {}
  ) {
    const blocks: any[] = [];
    const entities: any[] = [];

    const walkInline = (
      node: any,
      ctx: { text: string; styles: any[]; entityRanges: any[] }
    ) => {
      for (const child of node.childNodes || []) {
        if (child.nodeName === '#text') {
          ctx.text += child.value || '';
          continue;
        }

        const offset = ctx.text.length;
        walkInline(child, ctx);
        const length = ctx.text.length - offset;
        if (!length) {
          continue;
        }

        if (child.nodeName === 'strong') {
          ctx.styles.push({ offset, length, style: 'bold' });
        }

        if (child.nodeName === 'a') {
          const url = (child.attrs || []).find(
            (a: any) => a.name === 'href'
          )?.value;
          if (url) {
            const key = entities.length;
            entities.push({
              key: String(key),
              value: {
                type: 'link',
                mutability: 'mutable',
                data: { url },
              },
            });
            ctx.entityRanges.push({ offset, length, key });
          }
        }
      }
    };

    const makeBlock = (
      text: string,
      type: string,
      styles: any[] = [],
      entityRanges: any[] = []
    ) => ({
      key: `b${blocks.length}`,
      text,
      type,
      ...(styles.length ? { inline_style_ranges: styles } : {}),
      ...(entityRanges.length ? { entity_ranges: entityRanges } : {}),
    });

    const pushBlock = (node: any, type: string) => {
      const ctx = { text: '', styles: [] as any[], entityRanges: [] as any[] };
      walkInline(node, ctx);
      if (ctx.text.trim()) {
        blocks.push(makeBlock(ctx.text, type, ctx.styles, ctx.entityRanges));
      }

      // pictures inside the node (a list item can hold one) follow its text
      for (const src of this.articleImages(node)) {
        if (inlineMediaIds[src]) {
          pushImage(inlineMediaIds[src]);
        }
      }
    };

    const pushImage = (mediaId: string) => {
      const key = entities.length;
      entities.push({
        key: String(key),
        value: {
          type: 'image',
          mutability: 'immutable',
          data: {
            media_items: [
              // Must match the category the media was uploaded with -
              // lowercase, like the upload endpoint (the uppercase
              // TWEET_IMAGE in the docs example is wrong).
              { media_category: 'tweet_image', media_id: mediaId },
            ],
          },
        },
      });
      blocks.push(
        makeBlock(' ', 'atomic', [], [{ offset: 0, length: 1, key }])
      );
    };

    const fragment = parseFragment(html) as any;
    for (const node of fragment.childNodes || []) {
      switch (node.nodeName) {
        case 'h1':
          pushBlock(node, 'header-one');
          break;
        case 'h2':
          pushBlock(node, 'header-two');
          break;
        case 'h3':
          // header-three is documented as valid but X's draft endpoint 503s on
          // it (https://devcommunity.x.com/t/-/271312), downgrade to header-two
          // until X fixes their side.
          pushBlock(node, 'header-two');
          break;
        case 'ul':
        case 'ol':
          for (const li of (node.childNodes || []).filter(
            (n: any) => n.nodeName === 'li'
          )) {
            pushBlock(
              li,
              node.nodeName === 'ol'
                ? 'ordered-list-item'
                : 'unordered-list-item'
            );
          }
          break;
        case '#text':
          if ((node.value || '').trim()) {
            blocks.push(makeBlock(node.value, 'unstyled'));
          }
          break;
        default:
          pushBlock(node, 'unstyled');
          break;
      }
    }

    // The API requires at least one block.
    if (!blocks.length) {
      blocks.push(makeBlock(stripHtmlValidation('none', html), 'unstyled'));
    }

    for (const mediaId of embeddedMediaIds) {
      pushImage(mediaId);
    }

    return { blocks, entities };
  }

  private async finalizeArticle(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const settings = pendingData.settings || {};
    const coverMediaId = pendingData.coverMediaId;
    // All the post media is embedded in the article body; the cover comes
    // from its own settings field.
    const embeddedMediaIds = (pendingData.mediaIds || []).filter((f) => f);

    const draftUrl = 'https://api.x.com/2/articles/draft';
    const draftResponse = await this.fetch(draftUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', draftUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: settings.article_title,
        content_state: this.articleContentState(
          pendingData.message,
          embeddedMediaIds,
          pendingData.inlineMediaIds
        ),
        ...(coverMediaId
          ? {
              cover_media: {
                // Lowercase, matching the category the upload stored.
                media_category: 'tweet_image',
                media_id: coverMediaId,
              },
            }
          : {}),
      }),
    });
    const draftJson = (await draftResponse.json()) as {
      data?: { id: string };
      errors?: any[];
    };

    // The articles endpoints can return 2xx with an errors array (e.g. a
    // rejected cover) - don't swallow it.
    if (draftJson?.errors?.length) {
      console.log(
        'X article draft returned errors:',
        JSON.stringify(draftJson.errors)
      );
    }

    if (!draftJson?.data?.id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(draftJson),
        Buffer.from('{}'),
        'X could not create the article draft'
      );
    }

    if (settings.article_status !== 'published') {
      return {
        status: 'completed',
        postId: draftJson.data.id,
        releaseURL: `https://x.com/i/articles`,
      };
    }

    const publishUrl = `https://api.x.com/2/articles/${draftJson.data.id}/publish`;
    // The draft exists now: a rejected token must not refresh and repeat
    // finalizePost (refreshRepeat), that would create a second draft.
    const publishResponse = await this.fetch(publishUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', publishUrl, accessToken),
        'Content-Type': 'application/json',
      },
    }).catch((err) => {
      if (err instanceof RefreshToken) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(err.details || []),
          Buffer.from('{}'),
          'X created the article draft but could not publish it, check your drafts on X'
        );
      }

      throw err;
    });
    const publishJson = (await publishResponse.json()) as {
      data?: { post_id: string };
      errors?: any[];
    };

    if (publishJson?.errors?.length) {
      console.log(
        'X article publish returned errors:',
        JSON.stringify(publishJson.errors)
      );
    }

    if (!publishJson?.data?.post_id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(publishJson),
        Buffer.from('{}'),
        'X created the article draft but could not publish it, check your drafts on X'
      );
    }

    return {
      status: 'completed',
      postId: publishJson.data.post_id,
      releaseURL: `https://twitter.com/${integration.profile}/status/${publishJson.data.post_id}`,
    };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // Create with an arm -> confirm -> publish handshake: the create only runs
    // after checkPostStatus witnessed the intent, so a run that dies
    // mid-create is detectable and the tweet is never published twice. The
    // same protection covers articles - creating a draft isn't idempotent
    // either.
    if (!pendingData.attempting || !pendingData.confirmed) {
      return {
        status: 'pending',
        pendingData: { ...pendingData, attempting: true, confirmed: false },
      };
    }

    if (pendingData.settings?.post_type === 'article') {
      return this.finalizeArticle(accessToken, pendingData, integration);
    }

    const settings = pendingData.settings || {};
    const mediaIds = (pendingData.mediaIds || []).filter((f) => f);

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      ...(!settings.who_can_reply_post ||
      settings.who_can_reply_post === 'everyone'
        ? {}
        : {
            reply_settings: settings.who_can_reply_post,
          }),
      ...(settings.community
        ? {
            share_with_followers: true,
            community_id: settings.community?.split('/').pop() || '',
          }
        : {}),
      text: this.stripLinks()
        ? removeLinks(pendingData.message)
        : pendingData.message,
      ...(mediaIds.length ? { media: { media_ids: mediaIds } } : {}),
      made_with_ai: this.assetBoolean(settings.made_with_ai),
      paid_partnership: this.assetBoolean(settings.paid_partnership),
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', tweetUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return {
      status: 'completed',
      postId: data.id,
      releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they wait for the
  // transcoding and create the tweet inside the activity like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here is safe (the tweet is only created once the
      // media is ready), timing the activity out is not - a retried activity
      // would upload and publish again.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          this.identifier,
          '{}',
          Buffer.from('{}'),
          'X took too long to process the media, please try again'
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
      );

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(20000);
        continue;
      }

      const result =
        check.status === 'ready'
          ? await this.finalizePost(accessToken, check.pendingData, integration)
          : check;

      if (result.status === 'completed') {
        return [
          {
            postId: result.postId,
            id: response.id,
            releaseURL: result.releaseURL,
            status: 'posted',
          },
        ];
      }

      // finalize only armed the handshake (nothing to wait for), loop straight
      // into the witnessing check
      pendingData = result.pendingData;
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const client = await this.getClient(accessToken);
    const [commentPost] = postDetails;

    // upload media for the comment
    const uploadAll = await this.uploadMedia(client, [commentPost]);

    const media_ids = (uploadAll[commentPost.id] || []).filter((f) => f);

    const replyToId = lastCommentId || postId;

    // Comments are always tweets - flatten the editor HTML to plain text.
    const commentText = this.toTweetText(commentPost.message);

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      text: this.stripLinks() ? removeLinks(commentText) : commentText,
      ...(media_ids.length ? { media: { media_ids } } : {}),
      reply: { in_reply_to_tweet_id: replyToId },
      made_with_ai: this.assetBoolean(commentPost?.settings?.made_with_ai),
      paid_partnership: this.assetBoolean(
        commentPost?.settings?.paid_partnership
      ),
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', tweetUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return [
      {
        postId: data.id,
        id: commentPost.id,
        releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
        status: 'posted',
      },
    ];
  }

  private loadAllTweets = async (
    client: TwitterApi,
    id: string,
    until: string,
    since: string,
    token = '',
    page = 0
  ): Promise<TweetV2[]> => {
    const tweets = await client.v2.userTimeline(id, {
      'tweet.fields': ['public_metrics'],
      'user.fields': [],
      'poll.fields': [],
      'place.fields': [],
      'media.fields': [],
      exclude: ['replies', 'retweets'],
      start_time: since,
      end_time: until,
      max_results: 100,
      ...(token ? { pagination_token: token } : {}),
    });

    const list = tweets.data.data || [];

    // A page can hold fewer than 100 posts while more follow (replies and
    // reposts are filtered out of it), so page until there is no next_token.
    // X keeps the latest 3,200 posts of a timeline: 32 pages at most.
    return [
      ...list,
      ...(tweets.meta.next_token && page < 32
        ? await this.loadAllTweets(
            client,
            id,
            until,
            since,
            tweets.meta.next_token,
            page + 1
          )
        : []),
    ];
  };

  analyticsDays() {
    return process.env.DISABLE_X_ANALYTICS ? [] : [7, 30, 90];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ): Promise<AnalyticsData[]> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return [];
    }

    // offset moves the window back (offset = date is the previous period).
    // analyticsPreviousPeriod stays off: X bills every request, so loading
    // the previous period would double the cost of each analytics view
    const end = dayjs().subtract(offset, 'day');
    const until = offset ? end : end.endOf('day');
    const since = end.subtract(date > 100 ? 100 : date, 'day');

    const client = await this.getClient(accessToken);

    try {
      const tweets = uniqBy(
        await this.loadAllTweets(
          client,
          id,
          until.format('YYYY-MM-DDTHH:mm:ssZ'),
          since.format('YYYY-MM-DDTHH:mm:ssZ')
        ),
        (p) => p.id
      );

      if (tweets.length === 0) {
        return [];
      }

      // the timeline returns each post's metrics, no lookup by ids (which
      // takes 100 ids at most) is needed
      const metrics = tweets.reduce(
        (all, current) => {
          const counts = current.public_metrics;
          all.impression_count =
            (all.impression_count || 0) + +(counts?.impression_count || 0);
          all.bookmark_count =
            (all.bookmark_count || 0) + +(counts?.bookmark_count || 0);
          all.like_count = (all.like_count || 0) + +(counts?.like_count || 0);
          all.quote_count =
            (all.quote_count || 0) + +(counts?.quote_count || 0);
          all.reply_count =
            (all.reply_count || 0) + +(counts?.reply_count || 0);
          all.retweet_count =
            (all.retweet_count || 0) + +(counts?.retweet_count || 0);

          return all;
        },
        {
          impression_count: 0,
          bookmark_count: 0,
          like_count: 0,
          quote_count: 0,
          reply_count: 0,
          retweet_count: 0,
        }
      );

      return Object.entries(metrics).map(([key, value]) => ({
        label: key.replace('_count', '').replace('_', ' ').toUpperCase(),
        percentageChange: 5,
        // a start and an end value, the window's total: not a daily series
        notDaily: true,
        data: [
          {
            total: String(0),
            date: since.format('YYYY-MM-DD'),
          },
          {
            total: String(value),
            date: until.format('YYYY-MM-DD'),
          },
        ],
      }));
    } catch (err) {
      console.log(err);
    }
    return [];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return [];
    }

    const today = dayjs().format('YYYY-MM-DD');

    const client = await this.getClient(accessToken);

    try {
      // Fetch the specific tweet with public metrics
      const tweet = await client.v2.singleTweet(postId, {
        'tweet.fields': ['public_metrics', 'created_at'],
      });

      if (!tweet?.data?.public_metrics) {
        return [];
      }

      const metrics = tweet.data.public_metrics;

      const result: AnalyticsData[] = [];

      if (metrics.impression_count !== undefined) {
        result.push({
          label: 'Impressions',
          percentageChange: 0,
          data: [{ total: String(metrics.impression_count), date: today }],
        });
      }

      if (metrics.like_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(metrics.like_count), date: today }],
        });
      }

      if (metrics.retweet_count !== undefined) {
        result.push({
          label: 'Retweets',
          percentageChange: 0,
          data: [{ total: String(metrics.retweet_count), date: today }],
        });
      }

      if (metrics.reply_count !== undefined) {
        result.push({
          label: 'Replies',
          percentageChange: 0,
          data: [{ total: String(metrics.reply_count), date: today }],
        });
      }

      if (metrics.quote_count !== undefined) {
        result.push({
          label: 'Quotes',
          percentageChange: 0,
          data: [{ total: String(metrics.quote_count), date: today }],
        });
      }

      if (metrics.bookmark_count !== undefined) {
        result.push({
          label: 'Bookmarks',
          percentageChange: 0,
          data: [{ total: String(metrics.bookmark_count), date: today }],
        });
      }

      return result;
    } catch (err) {
      console.log('Error fetching X post analytics:', err);
    }

    return [];
  }

  override async mention(token: string, d: { query: string }) {
    const client = await this.getClient(token);

    try {
      const data = await client.v2.userByUsername(d.query, {
        'user.fields': ['username', 'name', 'profile_image_url'],
      });

      if (!data?.data?.username) {
        return [];
      }

      return [
        {
          id: data.data.username,
          image: data.data.profile_image_url,
          label: data.data.name,
        },
      ];
    } catch (err) {
      // an expired token is refreshed by the caller and the lookup repeated
      this.throwIfTokenExpired(err, client);
      console.log(err);
    }
    return [];
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }
}
