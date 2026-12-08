import { parse } from 'tldts';

export function getCookieUrlFromDomain(domain: string) {
  const url = parse(domain);
  return url.domain! ? '.' + url.domain! : url.hostname!;
}

// COOKIE_HOST_ONLY=true keeps the app's cookies on the host of FRONTEND_URL
// (no Domain attribute) instead of the registrable parent domain, so other
// sites under the same parent domain never receive them. It only works when
// the backend answers on the same host as the frontend (e.g. FRONTEND_URL/api),
// because a cookie without Domain belongs to the host that set it.
export const isCookieHostOnly = () => process.env.COOKIE_HOST_ONLY === 'true';

// The Domain attribute for the app's cookies: undefined (host-only) when
// COOKIE_HOST_ONLY is on, otherwise the upstream parent domain.
export function getCookieDomain(
  frontendUrl: string = process.env.FRONTEND_URL!
): string | undefined {
  return isCookieHostOnly() ? undefined : getCookieUrlFromDomain(frontendUrl);
}

// With COOKIE_HOST_ONLY on, the parent domain a cookie may still sit on from
// before the switch, so it can be expired. undefined when there is nothing to
// clear: the switch is off, the old domain was host-only already (localhost,
// IP), or FRONTEND_URL is the registrable domain itself (where a browser may
// treat both cookies as one, and clearing would drop the new one).
export function getLegacyCookieDomain(
  frontendUrl: string = process.env.FRONTEND_URL!
): string | undefined {
  if (!isCookieHostOnly() || !frontendUrl) {
    return undefined;
  }
  const legacy = getCookieUrlFromDomain(frontendUrl);
  const hostname = parse(frontendUrl).hostname;
  if (!legacy || !legacy.startsWith('.') || legacy.slice(1) === hostname) {
    return undefined;
  }
  return legacy;
}

const legacyClearFlags = () =>
  !process.env.NOT_SECURED
    ? { secure: true, httpOnly: true, sameSite: 'none' as const }
    : {};

// Expires the parent domain copy of a cookie (see getLegacyCookieDomain) on an
// express response. Without it the stale copy, created earlier, is sent first
// and wins over the new host-only cookie. No-op when there is nothing to clear.
export function clearLegacyCookie(
  res: { cookie: (name: string, value: string, options: any) => unknown },
  name: string
) {
  const domain = getLegacyCookieDomain();
  if (!domain) {
    return;
  }
  res.cookie(name, '', {
    domain,
    path: '/',
    expires: new Date(0),
    ...legacyClearFlags(),
  });
}

// The same as a raw Set-Cookie header, for responses whose cookie API keeps
// one cookie per name (Next.js). null when there is nothing to clear.
export function legacyCookieClearHeader(name: string): string | null {
  const domain = getLegacyCookieDomain();
  if (!domain) {
    return null;
  }
  const secured = !process.env.NOT_SECURED;
  return [
    `${name}=`,
    'Path=/',
    `Expires=${new Date(0).toUTCString()}`,
    'Max-Age=0',
    `Domain=${domain}`,
    ...(secured ? ['Secure', 'HttpOnly', 'SameSite=None'] : []),
  ].join('; ');
}

// Appends the legacy clears to a Next.js response. Call it after the last
// response.cookies.set: every cookies.set rewrites all Set-Cookie headers.
export function appendLegacyCookieClears(
  headers: { append: (name: string, value: string) => void },
  names: string[]
) {
  for (const name of names) {
    const header = legacyCookieClearHeader(name);
    if (header) {
      headers.append('Set-Cookie', header);
    }
  }
}
