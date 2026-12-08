process.env.JWT_SECRET = 'test-secret';

jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
// ESM-only, not needed for these controller methods
jest.mock('isomorphic-dompurify', () => ({
  __esModule: true,
  default: { sanitize: (s: string) => s, addHook: jest.fn() },
}));

import express from 'express';
import { AddressInfo } from 'net';
import {
  appendLegacyCookieClears,
  getCookieDomain,
  getCookieUrlFromDomain,
  getLegacyCookieDomain,
  isCookieHostOnly,
  legacyCookieClearHeader,
} from '@gitroom/helpers/subdomain/subdomain.management';
import { removeAuth } from '@gitroom/backend/services/auth/auth.middleware';
import { UsersController } from '@gitroom/backend/api/routes/users.controller';

// loaded untyped: next's global types in the backend program change how tsc
// reports unrelated files
const { NextResponse } = jest.requireActual('next/server');

const FRONTEND = 'https://postiz.privatopia.de';
const HOST = 'postiz.privatopia.de';

const ORIGINAL_ENV = { ...process.env };
const setEnv = (env: Record<string, string | undefined>) => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
};

afterEach(() => {
  setEnv({
    FRONTEND_URL: ORIGINAL_ENV.FRONTEND_URL,
    COOKIE_HOST_ONLY: ORIGINAL_ENV.COOKIE_HOST_ONLY,
    NOT_SECURED: ORIGINAL_ENV.NOT_SECURED,
  });
});

// --- a minimal browser cookie store (RFC 6265 5.3), enough to check that the
// cookies the app sets are the ones it later deletes ---

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
}

const parseSetCookie = (header: string) => {
  const [pair, ...attrs] = header.split(';').map((p) => p.trim());
  const eq = pair.indexOf('=');
  const attributes: Record<string, string> = {};
  for (const attr of attrs) {
    const i = attr.indexOf('=');
    const key = (i === -1 ? attr : attr.slice(0, i)).toLowerCase();
    attributes[key] = i === -1 ? '' : attr.slice(i + 1);
  }
  return {
    name: pair.slice(0, eq),
    value: decodeURIComponent(pair.slice(eq + 1)),
    attributes,
  };
};

class Jar {
  cookies: StoredCookie[] = [];

  apply(host: string, setCookies: string[]) {
    for (const header of setCookies) {
      const { name, value, attributes } = parseSetCookie(header);
      const domainAttr = attributes.domain?.replace(/^\./, '').toLowerCase();
      if (
        domainAttr &&
        host !== domainAttr &&
        !host.endsWith('.' + domainAttr)
      ) {
        continue; // the browser rejects a domain the host is not under
      }
      const cookie: StoredCookie = {
        name,
        value,
        domain: domainAttr || host,
        hostOnly: !domainAttr,
        path: attributes.path || '/',
      };
      const expired =
        (attributes['max-age'] !== undefined &&
          Number(attributes['max-age']) <= 0) ||
        (attributes.expires !== undefined &&
          new Date(attributes.expires).getTime() <= Date.now());
      // keyed by name, domain, host-only flag and path (as Chromium does)
      this.cookies = this.cookies.filter(
        (c) =>
          !(
            c.name === cookie.name &&
            c.domain === cookie.domain &&
            c.hostOnly === cookie.hostOnly &&
            c.path === cookie.path
          )
      );
      if (!expired) {
        this.cookies.push(cookie);
      }
    }
  }

  // the cookies a request to host gets
  sentTo(host: string, name: string) {
    return this.cookies.filter(
      (c) =>
        c.name === name &&
        (c.hostOnly
          ? c.domain === host
          : host === c.domain || host.endsWith('.' + c.domain))
    );
  }
}

// run an express handler and return the Set-Cookie headers it sent
const setCookiesOf = async (
  handler: (req: express.Request, res: express.Response) => unknown
) => {
  const app = express();
  app.post('/', async (req, res) => {
    await handler(req, res);
    if (!res.headersSent) {
      res.status(200).send();
    }
  });
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
    });
    return response.headers.getSetCookie();
  } finally {
    server.close();
  }
};

const users = () =>
  new UsersController(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
const superAdmin = { isSuperAdmin: true } as any;

describe('cookie domain helpers', () => {
  it('keeps the upstream parent domain without the switch', () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: undefined });
    expect(getCookieUrlFromDomain(FRONTEND)).toBe('.privatopia.de');
    expect(isCookieHostOnly()).toBe(false);
    expect(getCookieDomain()).toBe('.privatopia.de');
    expect(getLegacyCookieDomain()).toBeUndefined();
    expect(legacyCookieClearHeader('auth')).toBeNull();
  });

  it('only turns on with exactly "true"', () => {
    setEnv({ FRONTEND_URL: FRONTEND });
    for (const value of ['false', '1', 'TRUE', '']) {
      process.env.COOKIE_HOST_ONLY = value;
      expect(getCookieDomain()).toBe('.privatopia.de');
    }
  });

  it('drops the Domain attribute and reports the legacy domain with the switch', () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    expect(getCookieDomain()).toBeUndefined();
    expect(getLegacyCookieDomain()).toBe('.privatopia.de');
  });

  it('has no legacy domain for localhost, an IP or the registrable domain itself', () => {
    setEnv({ COOKIE_HOST_ONLY: 'true' });
    expect(getLegacyCookieDomain('http://localhost:4200')).toBeUndefined();
    expect(getLegacyCookieDomain('http://192.168.1.10:4200')).toBeUndefined();
    expect(getLegacyCookieDomain('https://privatopia.de')).toBeUndefined();
    expect(getLegacyCookieDomain('https://a.b.privatopia.co.uk')).toBe(
      '.privatopia.co.uk'
    );
  });

  it('builds the legacy clear header for secured and NOT_SECURED setups', () => {
    setEnv({
      FRONTEND_URL: FRONTEND,
      COOKIE_HOST_ONLY: 'true',
      NOT_SECURED: undefined,
    });
    expect(legacyCookieClearHeader('auth')).toBe(
      'auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Domain=.privatopia.de; Secure; HttpOnly; SameSite=None'
    );
    process.env.NOT_SECURED = 'true';
    expect(legacyCookieClearHeader('auth')).toBe(
      'auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Domain=.privatopia.de'
    );
  });
});

describe('backend cookies', () => {
  it('upstream: set and delete on the parent domain, nothing extra', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: undefined });
    const set = await setCookiesOf((req, res) =>
      users().changeOrg('org-1', res)
    );
    expect(set).toHaveLength(1);
    expect(set[0]).toMatch(/^showorg=org-1; Domain=\.privatopia\.de; Path=\//);

    const jar = new Jar();
    jar.apply(HOST, set);
    expect(jar.sentTo('other.privatopia.de', 'showorg')).toHaveLength(1);

    jar.apply(HOST, await setCookiesOf((req, res) => users().logout(res)));
    expect(jar.cookies).toEqual([]);
  });

  it('host-only: the cookie stays on the app host and replaces the legacy copy', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jar = new Jar();
    // left over from before the switch
    jar.apply(HOST, [
      'showorg=old; Domain=.privatopia.de; Path=/',
      'impersonate=old; Domain=.privatopia.de; Path=/',
      'auth=old; Domain=.privatopia.de; Path=/',
    ]);

    const changeOrg = await setCookiesOf((req, res) =>
      users().changeOrg('org-1', res)
    );
    for (const header of changeOrg) {
      expect(header.startsWith('showorg=')).toBe(true);
    }
    const added = changeOrg.find((h) => h.startsWith('showorg=org-1'))!;
    expect(added).not.toMatch(/Domain=/i);
    expect(added).toMatch(/Path=\//);
    jar.apply(HOST, changeOrg);
    expect(jar.sentTo(HOST, 'showorg').map((c) => c.value)).toEqual(['org-1']);
    expect(jar.sentTo('other.privatopia.de', 'showorg')).toEqual([]);

    jar.apply(
      HOST,
      await setCookiesOf((req, res) =>
        users().setImpersonate(superAdmin, 'user-2', res)
      )
    );
    expect(jar.sentTo(HOST, 'impersonate').map((c) => c.value)).toEqual([
      'user-2',
    ]);
    expect(jar.sentTo('other.privatopia.de', 'impersonate')).toEqual([]);

    // logout removes the host-only cookies and the legacy auth cookie
    jar.apply(HOST, await setCookiesOf((req, res) => users().logout(res)));
    expect(jar.cookies).toEqual([]);
  });

  it('host-only: removeAuth clears both the host-only and the legacy auth cookie', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jar = new Jar();
    jar.apply(HOST, [
      'auth=old; Domain=.privatopia.de; Path=/',
      'auth=new; Path=/',
    ]);
    expect(jar.sentTo(HOST, 'auth')).toHaveLength(2);
    jar.apply(HOST, await setCookiesOf((req, res) => removeAuth(res)));
    expect(jar.cookies).toEqual([]);
  });

  it('host-only on the registrable domain: no legacy clear, the cookie survives', async () => {
    setEnv({ FRONTEND_URL: 'https://privatopia.de', COOKIE_HOST_ONLY: 'true' });
    const set = await setCookiesOf((req, res) =>
      users().changeOrg('org-1', res)
    );
    expect(set).toHaveLength(1);
    expect(set[0]).not.toMatch(/Domain=/i);
  });
});

describe('frontend proxy cookies (next/server)', () => {
  // the same calls as apps/frontend/src/proxy.ts on /auth/logout
  const logoutResponse = () => {
    const response = NextResponse.redirect(new URL('/auth/login', FRONTEND));
    response.cookies.set('auth', '', {
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: false,
      maxAge: -1,
      domain: getCookieDomain(),
    });
    appendLegacyCookieClears(response.headers, [
      'auth',
      'showorg',
      'impersonate',
    ]);
    return response.headers.getSetCookie() as string[];
  };

  it('upstream: one delete on the parent domain', () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: undefined });
    const set = logoutResponse();
    expect(set).toHaveLength(1);
    expect(set[0]).toMatch(/Domain=\.privatopia\.de/);
  });

  it('host-only: deletes the host cookie and every legacy copy', () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jar = new Jar();
    jar.apply(HOST, [
      'auth=new; Path=/',
      'auth=old; Domain=.privatopia.de; Path=/',
      'showorg=old; Domain=.privatopia.de; Path=/',
      'impersonate=old; Domain=.privatopia.de; Path=/',
    ]);
    const set = logoutResponse();
    expect(set).toHaveLength(4);
    expect(set[0]).not.toMatch(/Domain=/i);
    jar.apply(HOST, set);
    expect(jar.cookies).toEqual([]);
  });
});
