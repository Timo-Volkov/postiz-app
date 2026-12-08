import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';

@Injectable()
export class RefreshIntegrationService {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}
  // Two flows can refresh the same channel at once (two posts, a post and a
  // mention lookup). A provider whose refresh token is single-use (X OAuth
  // 2.0) accepts only the first, so the refreshes of a channel run one at a
  // time: a flow that waited finds the tokens the first one stored through
  // newerStoredChannel instead of spending the used refresh token again.
  async refresh(integration: Integration, cause = ''): Promise<false | AuthTokenDetails> {
    const lock = await this.acquireRefreshLock(integration.id);
    try {
      return await this.refreshLocked(integration, cause);
    } finally {
      await this.releaseRefreshLock(integration.id, lock);
    }
  }

  // Longer than a refresh takes (token call, database write, reConnect), so
  // the lock outlives its holder only when the holder died.
  private static readonly REFRESH_LOCK_MS = 30_000;
  private static readonly REFRESH_LOCK_POLL_MS = 250;

  // Without Redis, or when the holder doesn't let go in time, the refresh
  // runs without the lock, like before.
  private async acquireRefreshLock(id: string) {
    const key = `refresh_lock:${id}`;
    const value = makeSecureId(16);
    const deadline = Date.now() + RefreshIntegrationService.REFRESH_LOCK_MS;
    try {
      while (true) {
        if (
          (await ioRedis.set(
            key,
            value,
            'PX',
            RefreshIntegrationService.REFRESH_LOCK_MS,
            'NX'
          )) === 'OK'
        ) {
          return value;
        }
        if (Date.now() >= deadline) {
          return undefined;
        }
        await timer(RefreshIntegrationService.REFRESH_LOCK_POLL_MS);
      }
    } catch (err) {
      return undefined;
    }
  }

  // Only the holder deletes the lock: one that expired and was taken by
  // another flow is left alone.
  private async releaseRefreshLock(id: string, value?: string) {
    if (!value) {
      return;
    }
    const key = `refresh_lock:${id}`;
    try {
      if ((await ioRedis.get(key)) === value) {
        await ioRedis.del(key);
      }
    } catch (err) {
      /** the lock expires on its own **/
    }
  }

  private async refreshLocked(
    integration: Integration,
    cause = ''
  ): Promise<false | AuthTokenDetails> {
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const result = await this.refreshProcess(
      integration,
      socialProvider,
      cause
    );

    if (!result) {
      return false as const;
    }

    const { tokens: refresh, fromStore } = result;

    // Tokens read from the stored channel are already there: writing them
    // back could overwrite newer ones another flow stored meanwhile.
    if (fromStore) {
      return refresh;
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      // a root that is a page id (older channels) names no login: other
      // organizations' channels of that page can belong to other logins
      !!socialProvider.oneTimeToken &&
        !socialProvider.isPageId?.(integration.rootInternalId || ''),
      integration.organizationId,
      integration.name,
      // the picture is kept as it is: re-uploading it before the tokens are
      // written would delay (or, on a crash, lose) a single-use refresh
      // token X has already rotated
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      // stored only if no reconnect moved the channel meanwhile
      integration.rootInternalId
    );

    return refresh;
  }

  public async setBetweenSteps(integration: Integration, cause = '') {
    await this._integrationService.setBetweenRefreshSteps(integration.id);
    await this._integrationService.informAboutRefreshError(
      integration.organizationId,
      integration,
      cause
    );
  }

  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflow`, {
        workflowId: `refresh_${id}`,
        args: [{integrationId: id, organizationId: orgId}],
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
      });
  }

  // A stored access token is only reused with this much time left: its stored
  // expiration is computed after the provider answered, a little later than
  // the real one, and the caller still has to use it (a post can upload a
  // long video first). At most one extra refresh per token lifetime.
  private static readonly STORED_TOKEN_MARGIN = 5 * 60_000;

  private isStoredTokenValid(stored: Integration) {
    return (
      !!stored.tokenExpiration &&
      stored.tokenExpiration.getTime() >
        Date.now() + RefreshIntegrationService.STORED_TOKEN_MARGIN
    );
  }

  private storedTokens(stored: Integration): AuthTokenDetails {
    return {
      id: stored.internalId,
      name: stored.name,
      username: stored.profile || '',
      picture: stored.picture || '',
      accessToken: stored.token,
      refreshToken: stored.refreshToken!,
      expiresIn: Math.floor(
        (stored.tokenExpiration!.getTime() - Date.now()) / 1000
      ),
    };
  }

  // A workflow keeps the channel as it was when the post started. A provider
  // whose refresh token is single-use (X) rejects that copy's refresh token
  // once anything refreshed the channel since, so the stored tokens are used
  // when they are newer: their access token while it is valid, otherwise
  // their refresh token. Only for the same channel and login, never for one
  // a reconnect moved or that is flagged, deleted or between steps.
  private async newerStoredChannel(integration: Integration) {
    // a failed read only skips this shortcut, the refresh runs as before
    const stored = await this._integrationService
      .getIntegrationById(integration.organizationId, integration.id)
      .catch(() => undefined);

    if (
      !stored ||
      stored.deletedAt ||
      stored.refreshNeeded ||
      stored.inBetweenSteps ||
      stored.internalId !== integration.internalId ||
      stored.providerIdentifier !== integration.providerIdentifier ||
      // an older workflow copy can lack the field: undefined is the same as null
      (stored.rootInternalId ?? null) !== (integration.rootInternalId ?? null) ||
      !stored.refreshToken ||
      stored.refreshToken === integration.refreshToken
    ) {
      return undefined;
    }

    return stored;
  }

  private async refreshProcess(
    integration: Integration,
    socialProvider: SocialProvider,
    cause = ''
  ): Promise<{ tokens: AuthTokenDetails; fromStore: boolean } | false> {
    const newer = await this.newerStoredChannel(integration);
    if (
      newer &&
      newer.token !== integration.token &&
      this.isStoredTokenValid(newer)
    ) {
      return { tokens: this.storedTokens(newer), fromStore: true };
    }

    // the tokens this refresh starts from
    const current = newer || integration;

    let refreshError: any = undefined;
    const refresh: false | AuthTokenDetails = await socialProvider
      .refreshToken(current.refreshToken!)
      .catch((err) => {
        refreshError = err;
        return false as const;
      });

    if (!refresh || !refresh.accessToken) {
      // Two flows can refresh the same channel at once (two posts, a post and
      // analytics). A provider that replaces the refresh token on every refresh
      // rejects the second one while the first is still storing its tokens:
      // wait for them and reuse them instead of flagging the channel.
      for (let attempt = 0; attempt < 3; attempt++) {
        const stored = await this._integrationService.getIntegrationById(
          integration.organizationId,
          integration.id
        );
        if (
          !stored ||
          stored.refreshNeeded ||
          stored.inBetweenSteps ||
          stored.deletedAt
        ) {
          break;
        }
        if (
          stored.internalId === integration.internalId &&
          stored.providerIdentifier === integration.providerIdentifier &&
          stored.refreshToken &&
          stored.refreshToken !== current.refreshToken &&
          stored.token !== current.token &&
          this.isStoredTokenValid(stored)
        ) {
          return { tokens: this.storedTokens(stored), fromStore: true };
        }
        if (attempt < 2) {
          await timer(1000 * (attempt + 1));
        }
      }

      console.error(
        `Could not refresh ${integration.providerIdentifier} integration ${integration.id}`,
        refreshError?.response?.data ||
          refreshError?.message ||
          refreshError ||
          'no access token returned'
      );

      // informAboutRefreshError (with the failure cause) already notifies
      // the user, and refreshNeeded sets the same flag disconnectChannel
      // would — calling disconnectChannel here sent a second, cause-less
      // copy of the same email for every failed refresh.
      // A channel that is already flagged keeps failing on every later
      // refresh attempt (e.g. hourly analytics polling of an expired token),
      // so only the attempt that flagged it notifies.
      const flagged = await this._integrationService.refreshNeeded(
        integration.organizationId,
        integration.id
      );

      if (flagged) {
        await this._integrationService.informAboutRefreshError(
          integration.organizationId,
          integration,
          socialProvider.refreshErrorMessage?.(refreshError) || cause
        );
      }

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return { tokens: refresh, fromStore: false };
    }

    let reConnect;
    try {
      reConnect = await socialProvider.reConnect(
        integration.rootInternalId,
        integration.internalId,
        refresh.accessToken
      );
    } catch (err: any) {
      console.error(
        `Could not reconnect ${integration.providerIdentifier} integration ${integration.id} after a successful token refresh`,
        err?.response?.data || err?.message || err
      );
      throw err;
    }

    return {
      tokens: {
        ...refresh,
        ...reConnect,
      },
      fromStore: false,
    };
  }
}
