process.env.JWT_SECRET = 'test-secret';

jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
// ESM-only, not needed for these controller methods
jest.mock('isomorphic-dompurify', () => ({
  __esModule: true,
  default: { sanitize: (s: string) => s, addHook: jest.fn() },
}));

import express from 'express';
import cookieParser from 'cookie-parser';
import { AddressInfo } from 'net';
import {
  appendLegacyCookieClears,
  getCookieDomain,
  getCookieUrlFromDomain,
  getLegacyCookieDomain,
  isCookieHostOnly,
  legacyCookieClearHeader,
} from '@gitroom/helpers/subdomain/subdomain.management';
import {
  AuthMiddleware,
  HOST_ONLY_MARKER_COOKIE,
  migrateLegacyCookies,
  removeAuth,
} from '@gitroom/backend/services/auth/auth.middleware';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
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
      // keyed by name, domain, host-only flag and path (as Chromium does); a
      // replaced cookie keeps its creation time, so its place in the list
      const index = this.cookies.findIndex(
        (c) =>
          c.name === cookie.name &&
          c.domain === cookie.domain &&
          c.hostOnly === cookie.hostOnly &&
          c.path === cookie.path
      );
      if (expired) {
        if (index !== -1) {
          this.cookies.splice(index, 1);
        }
      } else if (index !== -1) {
        this.cookies[index] = cookie;
      } else {
        this.cookies.push(cookie);
      }
    }
  }

  // the Cookie header a request to host sends: all paths are '/', so the
  // order is the creation order
  header(host: string) {
    return this.cookies
      .filter((c) =>
        c.hostOnly
          ? c.domain === host
          : host === c.domain || host.endsWith('.' + c.domain)
      )
      .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
      .join('; ');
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
  handler: (
    req: express.Request,
    res: express.Response,
    next: () => void
  ) => unknown,
  cookieHeader?: string,
  headers: Record<string, string> = {}
) => {
  const app = express();
  app.use(cookieParser());
  app.post('/', async (req, res) => {
    try {
      await handler(req, res, () => undefined);
    } catch (err) {
      res.status(500);
    }
    if (!res.headersSent) {
      res.status(res.statusCode || 200).send();
    }
  });
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: {
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...headers,
      },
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

describe('moving an existing session to the app host (AuthMiddleware)', () => {
  const token = () =>
    AuthService.signJWT({ id: 'user-1', email: 'a@b.c', activated: true });
  const LEGACY = 'Domain=.privatopia.de; Path=/';

  const middleware = () =>
    new AuthMiddleware(
      {
        getOrgsByUserId: jest.fn(async () => [
          { id: 'org-1', apiKey: 'key', users: [{ disabled: false }] },
          { id: 'org-2', apiKey: 'key', users: [{ disabled: false }] },
        ]),
        getUserOrg: jest.fn(async () => null),
        updateApiKey: jest.fn(),
      } as any,
      {
        getUserById: jest.fn(async () => ({
          id: 'user-1',
          email: 'a@b.c',
          activated: true,
          isSuperAdmin: false,
        })),
      } as any
    );

  // runs the middleware like the API does; reached tells if the request got
  // to the controller
  const request = async (jar: Jar, headers: Record<string, string> = {}) => {
    let reached = false;
    const set = await setCookiesOf(
      async (req, res) => {
        await middleware().use(req, res, () => {
          reached = true;
        });
      },
      jar.header(HOST),
      headers
    );
    return { set, reached };
  };

  it('a legacy session: moved once, then left alone', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jwt = token();
    const jar = new Jar();
    jar.apply(HOST, [`auth=${jwt}; ${LEGACY}`, `showorg=org-2; ${LEGACY}`]);

    const first = await request(jar);
    expect(first.reached).toBe(true);
    jar.apply(HOST, first.set);
    expect(jar.sentTo('other.privatopia.de', 'auth')).toEqual([]);
    expect(jar.sentTo('other.privatopia.de', 'showorg')).toEqual([]);
    expect(jar.sentTo(HOST, 'auth').map((c) => [c.value, c.hostOnly])).toEqual([
      [jwt, true],
    ]);
    expect(jar.sentTo(HOST, 'showorg').map((c) => c.value)).toEqual(['org-2']);
    expect(jar.sentTo(HOST, HOST_ONLY_MARKER_COOKIE)).toHaveLength(1);

    const second = await request(jar);
    expect(second.reached).toBe(true);
    expect(second.set).toEqual([]);
  });

  it('both copies: the one the request used stays, on the app host only', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const legacy = token();
    const jar = new Jar();
    jar.apply(HOST, [`auth=${legacy}; ${LEGACY}`, 'auth=newer; Path=/']);
    // express keeps the first copy: the older, parent domain one
    const { set, reached } = await request(jar);
    expect(reached).toBe(true);
    jar.apply(HOST, set);
    expect(jar.sentTo(HOST, 'auth').map((c) => [c.value, c.hostOnly])).toEqual([
      [legacy, true],
    ]);
    expect(jar.cookies.filter((c) => !c.hostOnly)).toEqual([]);
  });

  it('nothing to move: switch off, header auth, marker set, apex domain', async () => {
    const jwt = token();
    const legacyJar = () => {
      const jar = new Jar();
      jar.apply(HOST, [`auth=${jwt}; ${LEGACY}`]);
      return jar;
    };

    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: undefined });
    expect(await request(legacyJar())).toEqual({ set: [], reached: true });

    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    expect(await request(new Jar(), { auth: jwt })).toEqual({
      set: [],
      reached: true,
    });

    const marked = legacyJar();
    marked.apply(HOST, [`${HOST_ONLY_MARKER_COOKIE}=1; Path=/`]);
    expect(await request(marked)).toEqual({ set: [], reached: true });

    setEnv({ FRONTEND_URL: 'https://privatopia.de', COOKIE_HOST_ONLY: 'true' });
    const apex = new Jar();
    apex.apply('privatopia.de', [`auth=${jwt}; ${LEGACY}`]);
    let reached = false;
    const set = await setCookiesOf(
      async (req, res) =>
        middleware().use(req, res, () => {
          reached = true;
        }),
      apex.header('privatopia.de')
    );
    expect({ set, reached }).toEqual({ set: [], reached: true });
  });

  it('an impersonating super admin: auth and impersonate are moved', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jwt = token();
    const jar = new Jar();
    jar.apply(HOST, [
      `auth=${jwt}; ${LEGACY}`,
      `impersonate=user-2; ${LEGACY}`,
    ]);
    let reached = false;
    const set = await setCookiesOf(
      async (req, res) =>
        new AuthMiddleware(
          {
            getUserOrg: jest.fn(async () => ({
              user: { id: 'user-2', email: 'x@y.z' },
              organization: { id: 'org-9', users: [{ userId: 'user-2' }] },
            })),
          } as any,
          {
            getUserById: jest.fn(async () => ({
              id: 'user-1',
              activated: true,
              isSuperAdmin: true,
            })),
          } as any
        ).use(req, res, () => {
          reached = true;
        }),
      jar.header(HOST)
    );
    expect(reached).toBe(true);
    jar.apply(HOST, set);
    expect(jar.cookies.filter((c) => !c.hostOnly)).toEqual([]);
    expect(jar.sentTo(HOST, 'impersonate').map((c) => c.value)).toEqual([
      'user-2',
    ]);
    expect(jar.sentTo(HOST, 'auth').map((c) => c.value)).toEqual([jwt]);
  });

  it('a refused request moves nothing', async () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const jar = new Jar();
    jar.apply(HOST, [`auth=not-a-jwt; ${LEGACY}`]);
    const { set, reached } = await request(jar);
    expect(reached).toBe(false);
    expect(set.some((h) => h.startsWith(HOST_ONLY_MARKER_COOKIE))).toBe(false);
  });

  it('never fails the request', () => {
    setEnv({ FRONTEND_URL: FRONTEND, COOKIE_HOST_ONLY: 'true' });
    const error = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const res = {
      cookie: () => {
        throw new Error('broken');
      },
    } as any;
    expect(() =>
      migrateLegacyCookies({ headers: {}, cookies: { auth: 'x' } } as any, res)
    ).not.toThrow();
    error.mockRestore();
  });
});
