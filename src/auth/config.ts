import { getPathAliasTarget, isPathProtected } from '@/app/path';
import type { NextAuthConfig } from 'next-auth';
import { NextResponse } from 'next/server';

// Split from ./server so the proxy/middleware bundle imports only this
// lightweight config (no Credentials provider, rate-limit, or redis graph).
export const authConfig: NextAuthConfig = {
  // Trust the request host: Auth.js does not auto-trust it off-Vercel
  // (Cloudflare Workers routing host is authoritative), and `next build`
  // prerenders /sign-in with no request host at all.
  // AUTH_URL must also be set (http locally, https in production) so the
  // session-cookie name/prefix is derived consistently by route handlers
  // and by the OpenNext middleware bundle.
  trustHost: true,
  providers: [],
  callbacks: {
    authorized({ auth, request }) {
      const { pathname } = request.nextUrl;
      const aliasTarget = getPathAliasTarget(pathname);

      // Check aliases against their targets since rewrites skip the proxy
      const isUrlProtected = isPathProtected(aliasTarget ?? pathname);
      const isUserLoggedIn = !!auth?.user;
      const isRequestAuthorized = !isUrlProtected || isUserLoggedIn;

      if (isRequestAuthorized && aliasTarget) {
        const url = request.nextUrl.clone();
        url.pathname = aliasTarget;
        return NextResponse.rewrite(url);
      }

      return isRequestAuthorized;
    },
  },
  pages: {
    signIn: '/sign-in',
  },
};
