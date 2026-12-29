import { NextRequest, NextResponse } from 'next/server';

function reject(status: 401 | 403 | 503, error: string) {
  return NextResponse.json({ success: false, error }, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function matchesOrigin(origin: string, request: NextRequest): boolean {
  try {
    const source = new URL(origin);
    if (source.origin !== origin || !['http:', 'https:'].includes(source.protocol)) return false;
    const target = request.nextUrl;
    if (origin === target.origin) return true;
    // NextURL normalizes 127.0.0.1 to localhost. Do not trust Host or forwarded headers.
    const loopback = new Set(['localhost', '127.0.0.1']);
    return loopback.has(source.hostname) && loopback.has(target.hostname)
      && source.protocol === target.protocol && source.port === target.port;
  } catch {
    return false;
  }
}

async function validBearer(header: string | null, expected: string): Promise<boolean> {
  const match = header?.match(/^Bearer ([^\s]+)$/i);
  const encoder = new TextEncoder();
  const [actualHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(match?.[1] ?? '')),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const actual = new Uint8Array(actualHash);
  const wanted = new Uint8Array(expectedHash);
  let difference = 0;
  for (let i = 0; i < wanted.length; i++) difference |= actual[i] ^ wanted[i];
  return Boolean(match) && difference === 0;
}

export async function middleware(request: NextRequest) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if ((origin !== null && !matchesOrigin(origin, request))
    || (site !== null && site !== 'same-origin' && site !== 'none')) {
    return reject(403, '禁止跨站访问');
  }

  const agent = request.nextUrl.pathname === '/api/agent'
    || request.nextUrl.pathname.startsWith('/api/agent/');
  const token = process.env.BK_TOOL_TOKEN;
  if (agent && !token) return reject(503, '工具访问尚未配置');

  const readOnly = request.method === 'GET' || request.method === 'HEAD';
  const sameOriginBrowser = site === 'same-origin' && (readOnly || origin !== null);
  const authorization = request.headers.get('authorization');
  // Explicit credentials are always checked, even on browser requests.
  if (!agent && sameOriginBrowser && authorization === null) return NextResponse.next();
  if (!token || !await validBearer(authorization, token)) return reject(401, '需要有效的工具访问凭证');

  return NextResponse.next();
}

export const config = { matcher: ['/api/:path*'] };
