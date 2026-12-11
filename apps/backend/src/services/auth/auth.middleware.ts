import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { User } from '@prisma/client';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import {
  clearLegacyCookie,
  getCookieDomain,
  getLegacyCookieDomain,
} from '@gitroom/helpers/subdomain/subdomain.management';
import { HttpForbiddenException } from '@gitroom/nestjs-libraries/services/exception.filter';
import { MastraService } from '@gitroom/nestjs-libraries/chat/mastra.service';
import { setSentryUserContext } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';

export const removeAuth = (res: Response) => {
  clearLegacyCookie(res, 'auth');
  res.cookie('auth', '', {
    domain: getCookieDomain(),
    ...(!process.env.NOT_SECURED
      ? {
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        }
      : {}),
    expires: new Date(0),
    maxAge: -1,
  });
  res.header('logout', 'true');
};

// the selected org or impersonated user is gone: refuse the request instead
// of running it elsewhere, and let the app reload without the stale cookie
const refuseStaleSelection = (res: Response, cookie: string) => {
  clearLegacyCookie(res, cookie);
  res.cookie(cookie, '', {
    domain: getCookieDomain(),
    ...(!process.env.NOT_SECURED
      ? {
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        }
      : {}),
    expires: new Date(0),
    maxAge: -1,
  });
  res.header('reload', 'true');
  res.status(403).send();
};

// Set once a browser's cookies were moved to the app's host (COOKIE_HOST_ONLY)
export const HOST_ONLY_MARKER_COOKIE = 'cookie_host_only';

// COOKIE_HOST_ONLY: a session from before the switch still authenticates with
// the parent domain copy, which login and logout replace, but an open session
// would keep it (and send it to every site under that domain) for up to a
// year. On the first authenticated request without the marker, write the
// cookies the request used again on this host, expire the parent domain
// copies and set the marker. Only cookie sessions: the cookie wins over the
// header, so a request with both still has its cookies moved; a header-only
// request (NOT_SECURED, extension) has nothing to move. Never fails the request.
export const migrateLegacyCookies = (req: Request, res: Response) => {
  try {
    if (
      !getLegacyCookieDomain() ||
      !req.cookies?.auth ||
      req.cookies?.[HOST_ONLY_MARKER_COOKIE]
    ) {
      return;
    }

    const options = {
      domain: getCookieDomain(),
      ...(!process.env.NOT_SECURED
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none' as const,
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    };

    for (const name of ['auth', 'showorg', 'impersonate']) {
      const value = req.cookies[name];
      if (typeof value !== 'string' || !value) {
        continue;
      }
      clearLegacyCookie(res, name);
      res.cookie(name, value, options);
    }
    res.cookie(HOST_ONLY_MARKER_COOKIE, '1', options);
  } catch (err) {
    console.error('Could not move the cookies to the app host:', err);
  }
};

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    private _organizationService: OrganizationService,
    private _userService: UsersService
  ) {}
  async use(req: Request, res: Response, next: NextFunction) {
    // The browser's own (httpOnly) session first: a page can set the header,
    // so it never replaces the visitor's account. Clients without cookies
    // (the mobile app) send the header
    const auth = req.cookies.auth || req.headers.auth;
    if (!auth) {
      throw new HttpForbiddenException();
    }
    try {
      // Verify the JWT signature only. Never trust authorization-relevant
      // claims (id, isSuperAdmin, activated) from the token body — always
      // re-resolve the user from the database using the id.
      const payload = AuthService.verifyJWT(auth) as
        | (User & { type?: string })
        | null;
      const orgHeader = req.cookies.showorg || req.headers.showorg;

      if (!payload?.id || typeof payload.id !== 'string') {
        throw new HttpForbiddenException();
      }

      // a reset link or an activation link is not a session. Sessions carry
      // activated: true; reset links signed before v2.26.3 carry neither a
      // type nor activated and must not pass as one
      if (payload.type === 'forgot' || payload.activated !== true) {
        throw new HttpForbiddenException();
      }

      let user = (await this._userService.getUserById(payload.id)) as User | null;

      if (!user) {
        throw new HttpForbiddenException();
      }

      if (!user.activated) {
        throw new HttpForbiddenException();
      }

      // signed before the password was reset or the account was activated
      if (AuthService.issuedBefore(payload, user.sessionsValidAfter)) {
        throw new HttpForbiddenException();
      }

      const impersonate = req.cookies.impersonate || req.headers.impersonate;
      if (user?.isSuperAdmin && impersonate) {
        const loadImpersonate = await this._organizationService.getUserOrg(
          impersonate
        );

        if (loadImpersonate) {
          user = loadImpersonate.user;
          user.isSuperAdmin = true;
          delete user.password;

          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-expect-error
          req.user = user;

          // @ts-ignore
          loadImpersonate.organization.users =
            loadImpersonate.organization.users.filter(
              (f) => f.userId === user.id
            );
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-expect-error
          req.org = loadImpersonate.organization;

          setSentryUserContext({
            userId: user.id,
            email: user.email,
            orgId: loadImpersonate.organization.id,
            paymentId: loadImpersonate.organization.paymentId,
          });
          migrateLegacyCookies(req, res);
          next();
          return;
        }

        refuseStaleSelection(res, 'impersonate');
        return;
      }

      delete user.password;
      const organization = (
        await this._organizationService.getOrgsByUserId(user.id)
      ).filter((f) => !f.users[0].disabled);
      const selectedOrg = orgHeader
        ? organization.find((org) => org.id === orgHeader)
        : undefined;

      if (orgHeader && !selectedOrg) {
        refuseStaleSelection(res, 'showorg');
        return;
      }

      const setOrg =
        selectedOrg ||
        organization.find((org) => org.subscription) ||
        organization[0];

      if (!setOrg) {
        throw new HttpForbiddenException();
      }

      if (!setOrg.apiKey) {
        await this._organizationService.updateApiKey(setOrg.id);
      }

      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      req.user = user;

      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      req.org = setOrg;

      setSentryUserContext({
        userId: user.id,
        email: user.email,
        orgId: setOrg.id,
        paymentId: setOrg.paymentId,
      });
    } catch (err) {
      throw new HttpForbiddenException();
    }
    migrateLegacyCookies(req, res);
    next();
  }
}
