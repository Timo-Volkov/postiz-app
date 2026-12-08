process.env.JWT_SECRET = 'test-secret';

jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
// ESM-only, not needed for this controller method
jest.mock('isomorphic-dompurify', () => ({
  __esModule: true,
  default: { sanitize: (s: string) => s, addHook: jest.fn() },
}));

import { IntegrationsController } from './integrations.controller';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

describe('IntegrationsController.functionIntegration', () => {
  const org = { id: 'org' } as any;
  const body = { id: 'channel-1', name: 'mention', data: { query: 'some' } } as any;
  let provider: any;
  let refresh: jest.Mock;
  let controller: IntegrationsController;

  beforeEach(() => {
    provider = {
      identifier: 'x',
      mention: jest.fn(),
    };
    // a guard so an unbounded refresh loop fails the test instead of hanging it
    refresh = jest.fn(async () => {
      if (refresh.mock.calls.length > 3) {
        throw new Error('refresh loop');
      }
      return { accessToken: 'oauth2:new', refreshToken: 'refresh-new' };
    });
    controller = new IntegrationsController(
      {
        getSocialIntegration: () => provider,
        isDashboardCallable: () => true,
      } as any,
      {
        getIntegrationById: jest.fn(async () => ({
          id: 'channel-1',
          organizationId: 'org',
          providerIdentifier: 'x',
          internalId: '42',
          token: 'oauth2:old',
          tokenExpiration: new Date(Date.now() + 3600_000),
        })),
        needsPageSelection: () => false,
        disconnectChannel: jest.fn(),
      } as any,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any
    );
  });

  it('refreshes once and calls the platform again with the new token', async () => {
    provider.mention
      .mockRejectedValueOnce(new RefreshToken('x', '{}', '{}'))
      .mockResolvedValueOnce([{ id: '1', label: 'Some', image: '' }]);

    const result = await controller.functionIntegration(org, body);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(provider.mention).toHaveBeenCalledTimes(2);
    expect(result).toEqual([{ id: '1', label: 'Some', image: '' }]);
  });

  it('stops after one refresh when the platform keeps rejecting the token', async () => {
    provider.mention.mockRejectedValue(new RefreshToken('x', '{}', '{}'));

    const result = await controller.functionIntegration(org, body);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(provider.mention).toHaveBeenCalledTimes(2);
    expect(result).toBe(false);
  });
});
