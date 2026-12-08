process.env.JWT_SECRET = 'test-secret';

jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator', () => ({
  isSafePublicHttpsUrl: jest.fn(async () => true),
}));
jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher', () => ({
  ssrfSafeDispatcher: {},
  getSsrfSafeDispatcher: () => undefined,
}));

import { createHash } from 'crypto';
import { TwitterApi, TwitterApiv2 } from 'twitter-api-v2';
import { XProvider } from './x.provider';
import { BadBody, RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const ENV_KEYS = ['X_CLIENT_ID', 'X_CLIENT_SECRET', 'X_API_KEY', 'X_API_SECRET', 'X_URL', 'FRONTEND_URL'];

const jsonResponse = (status: number, body: any) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('X provider OAuth 2.0 next to OAuth 1.0a', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let provider: XProvider;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.X_API_KEY = 'consumer-key';
    process.env.X_API_SECRET = 'consumer-secret';
    process.env.FRONTEND_URL = 'https://postiz.example.com';
    provider = new XProvider();
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  const enableOAuth2 = () => {
    process.env.X_CLIENT_ID = 'client-id';
    process.env.X_CLIENT_SECRET = 'client-secret';
  };

  const tokenRequest = (call = 0) => {
    const [url, init] = fetchMock.mock.calls[call];
    return {
      url,
      method: init.method,
      headers: init.headers as Record<string, string>,
      body: Object.fromEntries(new URLSearchParams(init.body as URLSearchParams)),
    };
  };

  describe('generateAuthUrl', () => {
    it('keeps the OAuth 1.0a link when no OAuth 2.0 client is configured', async () => {
      const authLink = jest
        .spyOn(TwitterApi.prototype, 'generateAuthLink')
        .mockResolvedValue({
          url: 'https://api.x.com/oauth/authenticate?oauth_token=req-token',
          oauth_token: 'req-token',
          oauth_token_secret: 'req-secret',
          oauth_callback_confirmed: 'true',
        });

      const result = await provider.generateAuthUrl();

      expect(authLink).toHaveBeenCalledWith(
        'https://postiz.example.com/integrations/social/x',
        { authAccessType: 'write', linkMode: 'authenticate', forceLogin: false }
      );
      expect(result).toEqual({
        url: 'https://api.x.com/oauth/authenticate?oauth_token=req-token',
        codeVerifier: 'req-token:req-secret',
        state: 'req-token',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('needs both the client id and the secret to switch to OAuth 2.0', async () => {
      process.env.X_CLIENT_ID = 'client-id';
      const authLink = jest
        .spyOn(TwitterApi.prototype, 'generateAuthLink')
        .mockResolvedValue({
          url: 'https://api.x.com/oauth/authenticate?oauth_token=t',
          oauth_token: 't',
          oauth_token_secret: 's',
          oauth_callback_confirmed: 'true',
        });

      await provider.generateAuthUrl();

      expect(authLink).toHaveBeenCalledTimes(1);
    });

    it('builds an OAuth 2.0 PKCE authorize URL when the client is configured', async () => {
      enableOAuth2();
      process.env.X_URL = 'https://x-callback.example.com';
      const authLink = jest.spyOn(TwitterApi.prototype, 'generateAuthLink');

      const { url, codeVerifier, state } = await provider.generateAuthUrl();
      const parsed = new URL(url);

      expect(authLink).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(parsed.origin + parsed.pathname).toBe('https://x.com/i/oauth2/authorize');
      expect(parsed.searchParams.get('response_type')).toBe('code');
      expect(parsed.searchParams.get('client_id')).toBe('client-id');
      expect(parsed.searchParams.get('redirect_uri')).toBe(
        'https://x-callback.example.com/integrations/social/x'
      );
      expect(parsed.searchParams.get('scope')!.split(' ').sort()).toEqual(
        ['like.read', 'media.write', 'offline.access', 'tweet.read', 'tweet.write', 'users.read']
      );
      expect(parsed.searchParams.get('state')).toBe(state);
      expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
      expect(parsed.searchParams.get('code_challenge')).toBe(
        createHash('sha256').update(codeVerifier).digest('base64url')
      );
      // RFC 7636: 43-128 unreserved characters; a colon would be read as an
      // OAuth 1.0a verifier by authenticate()
      expect(codeVerifier).toMatch(/^[A-Za-z0-9]{43,128}$/);
      expect(state).toMatch(/^[A-Za-z0-9]{32}$/);
      expect(parsed.searchParams.has('client_secret')).toBe(false);
    });

    it('creates a new verifier and state for every connection', async () => {
      enableOAuth2();
      const first = await provider.generateAuthUrl();
      const second = await provider.generateAuthUrl();
      expect(first.codeVerifier).not.toBe(second.codeVerifier);
      expect(first.state).not.toBe(second.state);
    });
  });

  describe('authenticate', () => {
    const profile = {
      data: {
        id: '42',
        username: 'someone',
        name: 'Some One',
        verified: false,
        profile_image_url: 'https://pbs.twimg.com/p.jpg',
      },
    };

    it('exchanges the code with PKCE and stores a prefixed bearer token plus refresh token', async () => {
      enableOAuth2();
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          token_type: 'bearer',
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          expires_in: 7200,
          scope: 'tweet.read tweet.write users.read media.write like.read offline.access',
        })
      );
      const me = jest.spyOn(TwitterApiv2.prototype, 'me').mockImplementation(function (this: any) {
        // the profile is read with the new bearer token
        expect(this.getActiveTokens()).toEqual({ type: 'oauth2', bearerToken: 'access-1' });
        return Promise.resolve(profile as any);
      });

      const result = await provider.authenticate({ code: 'auth-code', codeVerifier: 'v'.repeat(64) });

      const request = tokenRequest();
      expect(request.url).toBe(TOKEN_URL);
      expect(request.method).toBe('POST');
      expect(request.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(request.headers.Authorization).toBe(
        'Basic ' + Buffer.from('client-id:client-secret').toString('base64')
      );
      expect(request.body).toEqual({
        grant_type: 'authorization_code',
        code: 'auth-code',
        redirect_uri: 'https://postiz.example.com/integrations/social/x',
        code_verifier: 'v'.repeat(64),
      });
      expect(me).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        id: '42',
        accessToken: 'oauth2:access-1',
        refreshToken: 'refresh-1',
        expiresIn: 7200,
        username: 'someone',
        name: 'Some One',
        picture: 'https://pbs.twimg.com/p.jpg',
      });
      expect(result.scopes).toContain('media.write');
    });

    it('keeps the OAuth 1.0a login for a token:secret verifier, even with OAuth 2.0 configured', async () => {
      enableOAuth2();
      const me = jest.fn().mockResolvedValue(profile);
      const login = jest.spyOn(TwitterApi.prototype, 'login').mockImplementation(function (this: any) {
        expect(this.getActiveTokens()).toMatchObject({
          type: 'oauth-1.0a',
          accessToken: 'req-token',
          accessSecret: 'req-secret',
        });
        return Promise.resolve({
          accessToken: 'user-token',
          accessSecret: 'user-secret',
          client: { v2: { me } },
        } as any);
      });

      const result = await provider.authenticate({
        code: 'oauth-verifier',
        codeVerifier: 'req-token:req-secret',
      });

      expect(login).toHaveBeenCalledWith('oauth-verifier');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        accessToken: 'user-token:user-secret',
        refreshToken: '',
        expiresIn: 999999999,
      });
      expect(result).not.toHaveProperty('scopes');
    });

    it('refuses a token answer without a refresh token instead of storing a channel that dies in two hours', async () => {
      enableOAuth2();
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'access-1', expires_in: 7200 }));
      const me = jest.spyOn(TwitterApiv2.prototype, 'me');

      await expect(
        provider.authenticate({ code: 'auth-code', codeVerifier: 'v'.repeat(64) })
      ).rejects.toBeInstanceOf(BadBody);
      expect(me).not.toHaveBeenCalled();
    });
  });

  describe('refreshToken', () => {
    it('answers an OAuth 1.0a channel (no refresh token) without calling X, like before', async () => {
      enableOAuth2();
      const result = await provider.refreshToken('');
      expect(result.accessToken).toBe('');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rotates the single-use refresh token without an extra profile read', async () => {
      enableOAuth2();
      fetchMock.mockResolvedValue(
        jsonResponse(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 })
      );
      const me = jest.spyOn(TwitterApiv2.prototype, 'me');

      const result = await provider.refreshToken('refresh-1');

      const request = tokenRequest();
      expect(request.url).toBe(TOKEN_URL);
      expect(request.headers.Authorization).toBe(
        'Basic ' + Buffer.from('client-id:client-secret').toString('base64')
      );
      expect(request.body).toEqual({ grant_type: 'refresh_token', refresh_token: 'refresh-1' });
      expect(result).toMatchObject({
        accessToken: 'oauth2:access-2',
        refreshToken: 'refresh-2',
        expiresIn: 7200,
      });
      expect(me).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails a rejected refresh token without leaking it into the error', async () => {
      enableOAuth2();
      fetchMock.mockResolvedValue(
        jsonResponse(400, {
          error: 'invalid_request',
          error_description: 'Value passed for the token was invalid.',
        })
      );

      const err = await provider.refreshToken('secret-refresh-token').catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(RefreshToken);
      expect(JSON.stringify({ message: err.message, details: err.details })).not.toContain(
        'secret-refresh-token'
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('signing follows the stored token, not the env', () => {
    const integration = { id: 'i', profile: 'someone', internalId: '42' } as any;
    const armed = {
      message: 'hello',
      settings: {},
      mediaIds: [] as string[],
      processingIds: [] as string[],
      attempting: true,
      confirmed: true,
    };

    it('posts with a Bearer header for an OAuth 2.0 token', async () => {
      fetchMock.mockResolvedValue(jsonResponse(201, { data: { id: '99' } }));

      const result = await provider.finalizePost('oauth2:access-1', armed, integration);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.x.com/2/tweets');
      expect(init.headers.Authorization).toBe('Bearer access-1');
      expect(result).toMatchObject({ status: 'completed', postId: '99' });
    });

    it('posts with an OAuth 1.0a signature for a token:secret channel, even with OAuth 2.0 configured', async () => {
      enableOAuth2();
      fetchMock.mockResolvedValue(jsonResponse(201, { data: { id: '99' } }));

      await provider.finalizePost('user-token:user-secret', armed, integration);

      const auth = fetchMock.mock.calls[0][1].headers.Authorization as string;
      expect(auth.startsWith('OAuth ')).toBe(true);
      expect(auth).toContain('oauth_consumer_key="consumer-key"');
      expect(auth).toContain('oauth_token="user-token"');
    });

    it('asks for a refresh when X rejects an expired OAuth 2.0 token on the create', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(401, { title: 'Unauthorized', type: 'about:blank', status: 401, detail: 'Unauthorized' })
      );

      await expect(
        provider.finalizePost('oauth2:expired', armed, integration)
      ).rejects.toBeInstanceOf(RefreshToken);
    });

    it('builds the twitter-api-v2 client from the stored token type', async () => {
      enableOAuth2();
      const oauth2 = await (provider as any).getClient('oauth2:access-1');
      const oauth1 = await (provider as any).getClient('user-token:user-secret');
      expect(oauth2.getActiveTokens()).toEqual({ type: 'oauth2', bearerToken: 'access-1' });
      expect(oauth1.getActiveTokens()).toMatchObject({
        type: 'oauth-1.0a',
        appKey: 'consumer-key',
        accessToken: 'user-token',
        accessSecret: 'user-secret',
      });
    });
  });

  describe('expired OAuth 2.0 tokens in the fork scheduled engagement', () => {
    const account = { id: 'target', token: 'oauth2:expired', additionalSettings: '[]' } as any;
    const source = { id: 'source', token: 'oauth2:source', providerIdentifier: 'x' } as any;
    const unauthorized = { code: 401, data: { title: 'Unauthorized', status: 401 } };

    beforeEach(() => {
      jest.spyOn(provider, 'stripLinks').mockReturnValue(false);
    });

    it('asks for a refresh when a scheduled comment hits an expired token (nothing was created)', async () => {
      const tweet = jest.spyOn(TwitterApiv2.prototype, 'tweet').mockRejectedValue(unauthorized);
      await expect(
        provider.addScheduledComment(account, source, '123', { comment: 'A reply' })
      ).rejects.toBeInstanceOf(RefreshToken);
      expect(tweet).toHaveBeenCalledTimes(1);
    });

    it('asks for a refresh when a quote hits an expired token', async () => {
      jest.spyOn(TwitterApiv2.prototype, 'tweet').mockRejectedValue(unauthorized);
      await expect(
        provider.repostPostUsers(account, source, '123', { mode: 'quote', quoteText: 'A quote' })
      ).rejects.toBeInstanceOf(RefreshToken);
    });

    it('still reports an ambiguous OAuth 2.0 failure as unconfirmed, without a retry', async () => {
      const tweet = jest
        .spyOn(TwitterApiv2.prototype, 'tweet')
        .mockRejectedValue(new Error('connection lost'));
      const err = await provider
        .addScheduledComment(account, source, '123', { comment: 'A reply' })
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadBody);
      expect(err).not.toBeInstanceOf(RefreshToken);
      expect(tweet).toHaveBeenCalledTimes(1);
    });

    it('keeps the OAuth 1.0a behaviour: a 401 stays an unconfirmed BadBody', async () => {
      jest.spyOn(TwitterApiv2.prototype, 'tweet').mockRejectedValue(unauthorized);
      const err = await provider
        .addScheduledComment({ ...account, token: 'user-token:user-secret' }, source, '123', {
          comment: 'A reply',
        })
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadBody);
      expect(err).not.toBeInstanceOf(RefreshToken);
    });

    it('asks for a refresh when a media upload hits an expired OAuth 2.0 token', async () => {
      jest.spyOn(provider as any, 'readOrFetch').mockResolvedValue(
        await require('sharp')({
          create: { width: 2, height: 2, channels: 3, background: '#fff' },
        })
          .png()
          .toBuffer()
      );
      const upload = jest
        .spyOn(TwitterApiv2.prototype, 'uploadMedia')
        .mockRejectedValue(unauthorized);

      await expect(
        provider.postPending(
          '42',
          'oauth2:expired',
          [{ id: 'p1', message: 'hi', settings: {}, media: [{ path: 'https://uploads.example.com/a.png' }] } as any],
          { id: 'i', profile: 'someone' } as any
        )
      ).rejects.toBeInstanceOf(RefreshToken);
      expect(upload).toHaveBeenCalledTimes(1);
    });
  });
  describe('blocking media wait of thread comments', () => {
    const unauthorized = { code: 401, data: { title: 'Unauthorized', status: 401 } };

    it('asks for a refresh when the OAuth 2.0 token expires during the processing wait', async () => {
      const get = jest.spyOn(TwitterApiv2.prototype, 'get').mockRejectedValue(unauthorized);
      await expect(
        (provider as any).waitForMediaProcessing(new TwitterApi('expired'), '123')
      ).rejects.toBeInstanceOf(RefreshToken);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it('keeps OAuth 1.0a errors as they were', async () => {
      jest.spyOn(TwitterApiv2.prototype, 'get').mockRejectedValue(unauthorized);
      const client = new TwitterApi({
        appKey: 'k',
        appSecret: 's',
        accessToken: 't',
        accessSecret: 'ts',
      });
      await expect(
        (provider as any).waitForMediaProcessing(client, '123')
      ).rejects.toBe(unauthorized);
    });
  });
});
