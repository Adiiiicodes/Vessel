import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Next.js auto-runs the function exported as `middleware` from this file
// (path: src/middleware.ts). Previously the file was named `proxy.ts` and the
// export was `proxy`, so Next.js silently ignored every check below.
export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const token = request.cookies.get('vessel-token')?.value;

  // Protected route prefixes — exact-or-slash-prefix match so e.g.
  // /dashboard-evil isn't treated as the /dashboard prefix.
  const protectedPrefixes = ['/dashboard', '/project'];

  const isProtectedRoute = protectedPrefixes.some((prefix) =>
    pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  const isApiRoute = pathname.startsWith('/api/');

  // Protected route without token → redirect to login
  if (isProtectedRoute && !token) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Authenticated user hitting /login or /register → redirect to dashboard
  if (token && (pathname === '/login' || pathname === '/register')) {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  // API routes auth (let the backend handle validation)
  if (isApiRoute && !pathname.startsWith('/api/auth')) {
    if (!token) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 },
      );
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder assets
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
