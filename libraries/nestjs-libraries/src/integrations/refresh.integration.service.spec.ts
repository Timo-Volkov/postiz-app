// In-memory Redis with the SET NX PX semantics the refresh lock relies on.
const redisData = new Map<string, string>();
let redisFails = false;
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    set: jest.fn(async (key: string, value: string, ...args: any[]) => {
      if (redisFails) throw new Error('redis down');
      if (args.includes('NX') && redisData.has(key)) return null;
      redisData.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key: string) => redisData.get(key) ?? null),
    del: jest.fn(async (key: string) => (redisData.delete(key) ? 1 : 0)),
  },
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: class {},
}));
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }));

import { RefreshIntegrationService } from './refresh.integration.service';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('RefreshIntegrationService', () => {
  // the channel as stored in the database (tokens decrypted)
  let stored: any;
  let integrationService: any;
  let provider: any;
  let service: RefreshIntegrationService;

  const channel = (overrides: any = {}) => ({
    id: 'channel-1',
    organizationId: 'org',
    internalId: '42',
    rootInternalId: '42',
    providerIdentifier: 'x',
    name: 'Some One',
    picture: 'https://uploads.example.com/p.jpg',
    profile: 'someone',
    token: 'oauth2:access-1',
    refreshToken: 'refresh-1',
    tokenExpiration: new Date(Date.now() - 60_000),
    refreshNeeded: false,
    inBetweenSteps: false,
    deletedAt: null,
    ...overrides,
  });

  beforeEach(() => {
    redisData.clear();
    redisFails = false;
    stored = channel();
    let generation = 1;
    // X OAuth 2.0: every refresh token works once and is replaced
    provider = {
      refreshToken: jest.fn(async (refreshToken: string) => {
        await wait(50);
        if (refreshToken !== stored.refreshToken || stored.used?.[refreshToken]) {
          throw new Error('invalid_request: Value passed for the token was invalid.');
        }
        stored.used = { ...(stored.used || {}), [refreshToken]: true };
        generation += 1;
        return {
          id: '',
          name: '',
          picture: '',
          username: '',
          accessToken: `oauth2:access-${generation}`,
          refreshToken: `refresh-${generation}`,
          expiresIn: 7200,
        };
      }),
    };
    integrationService = {
      getIntegrationById: jest.fn(async () => ({ ...stored })),
      createOrUpdateIntegration: jest.fn(
        async (...args: any[]) => {
          const [, , , , , , , , token, refreshToken, expiresIn] = args;
          stored = {
            ...stored,
            token,
            refreshToken,
            tokenExpiration: new Date(Date.now() + expiresIn * 1000),
            refreshNeeded: false,
          };
          return stored;
        }
      ),
      refreshNeeded: jest.fn(async () => true),
      informAboutRefreshError: jest.fn(async () => undefined),
    };
    service = new RefreshIntegrationService(
      { getSocialIntegration: () => provider } as any,
      integrationService,
      {} as any
    );
  });

  it('stores the rotated tokens without re-uploading the profile picture', async () => {
    const result = await service.refresh(channel() as any);

    expect(result).toMatchObject({ accessToken: 'oauth2:access-2', refreshToken: 'refresh-2' });
    expect(integrationService.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    const args = integrationService.createOrUpdateIntegration.mock.calls[0];
    // picture argument: undefined keeps the stored picture, a value would be
    // downloaded and uploaded again before the tokens are written
    expect(args[4]).toBeUndefined();
    expect(args[8]).toBe('oauth2:access-2');
    expect(args[9]).toBe('refresh-2');
    expect(stored.refreshToken).toBe('refresh-2');
  });

  it('runs concurrent refreshes of one channel one at a time, spending the single-use refresh token once', async () => {
    // two flows hold the same stale copy of the channel and both got a 401
    const [first, second] = await Promise.all([
      service.refresh(channel() as any),
      service.refresh(channel() as any),
    ]);

    expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    expect(provider.refreshToken).toHaveBeenCalledWith('refresh-1');
    expect(first).toMatchObject({ accessToken: 'oauth2:access-2' });
    // the waiting flow takes the stored tokens of the first refresh
    expect(second).toMatchObject({ accessToken: 'oauth2:access-2', refreshToken: 'refresh-2' });
    expect(integrationService.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(integrationService.refreshNeeded).not.toHaveBeenCalled();
    expect(integrationService.informAboutRefreshError).not.toHaveBeenCalled();
    expect(redisData.size).toBe(0);
  });

  it('does not make different channels wait for each other', async () => {
    const other = channel({ id: 'channel-2' });
    const started: string[] = [];
    provider.refreshToken.mockImplementation(async (refreshToken: string) => {
      started.push(refreshToken);
      // both must be in flight together
      await wait(100);
      expect(started).toHaveLength(2);
      return { id: '', name: '', picture: '', username: '', accessToken: 'a', refreshToken: 'r', expiresIn: 7200 };
    });

    await Promise.all([
      service.refresh(channel() as any),
      service.refresh(other as any),
    ]);
    expect(provider.refreshToken).toHaveBeenCalledTimes(2);
  });

  it('releases the lock when the refresh fails, and still flags the channel like before', async () => {
    provider.refreshToken.mockRejectedValue(new Error('invalid_request'));

    const result = await service.refresh(channel() as any);

    expect(result).toBe(false);
    expect(integrationService.refreshNeeded).toHaveBeenCalledTimes(1);
    expect(redisData.size).toBe(0);
  }, 10_000);

  it('refreshes without the lock when Redis is unavailable', async () => {
    redisFails = true;
    const result = await service.refresh(channel() as any);
    expect(result).toMatchObject({ accessToken: 'oauth2:access-2' });
  });

  it('treats a missing rootInternalId on an older workflow copy like null', async () => {
    // another flow already rotated the tokens of a channel without a root
    stored = channel({
      rootInternalId: null,
      token: 'oauth2:access-9',
      refreshToken: 'refresh-9',
      tokenExpiration: new Date(Date.now() + 3600_000),
    });

    const result = await service.refresh(channel({ rootInternalId: undefined }) as any);

    expect(result).toMatchObject({ accessToken: 'oauth2:access-9', refreshToken: 'refresh-9' });
    expect(provider.refreshToken).not.toHaveBeenCalled();
  });
});
