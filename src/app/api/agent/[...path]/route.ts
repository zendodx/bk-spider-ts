import { NextRequest } from 'next/server';
import { GET as search } from '@/app/api/community/search/route';
import { GET as stats } from '@/app/api/community/stats/route';
import { GET as query } from '@/app/api/listings/query/route';
import { GET as dates } from '@/app/api/listings/dates/route';
import { GET as priceHistory } from '@/app/api/listings/price-history/route';
import { GET as expired } from '@/app/api/listings/expired/route';
import { GET as favoriteGet, POST as favoritePost } from '@/app/api/favorite/route';
import { GET as noteGet } from '@/app/api/listings/note/route';
import { GET as settingsGet } from '@/app/api/settings/route';
import { getDb, initDatabase } from '@/lib/db/database';
import { getDBPath } from '@/lib/settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_BODY_BYTES = 32 * 1024;
const MAX_NOTE_LENGTH = 10000;
type Context = { params: { path: string[] } };
type Handler = (request: NextRequest) => Promise<Response>;
const reads: Record<string, Handler> = {
  'community/search': search,
  'community/stats': stats,
  'listings/query': query,
  'listings/dates': dates,
  'listings/price-history': priceHistory,
  'listings/expired': expired,
  favorite: favoriteGet,
  'listings/note': noteGet,
  settings: settingsGet,
};

function fail(status: number, error: string): Response {
  return Response.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function authenticate(request: NextRequest): Promise<Response | null> {
  const expected = process.env.BK_TOOL_TOKEN;
  if (!expected) return fail(503, '工具访问尚未配置');
  const match = request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i);
  const encoder = new TextEncoder();
  const hashes = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(match?.[1] ?? '')),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const actual = new Uint8Array(hashes[0]);
  const wanted = new Uint8Array(hashes[1]);
  let difference = 0;
  for (let i = 0; i < wanted.length; i++) difference |= actual[i] ^ wanted[i];
  if (!match || difference !== 0) return fail(401, '需要有效的工具访问凭证');

  const origin = request.headers.get('origin');
  if (origin !== null) {
    try {
      const source = new URL(origin);
      const target = request.nextUrl;
      const loopback = new Set(['localhost', '127.0.0.1']);
      const same = source.origin === origin && (origin === target.origin
        || (loopback.has(source.hostname) && loopback.has(target.hostname)
          && source.protocol === target.protocol && source.port === target.port));
      if (!same) return fail(403, '禁止跨站访问');
    } catch {
      return fail(403, '禁止跨站访问');
    }
  }
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return fail(403, '禁止跨站访问');
  return null;
}

function forwardedRequest(request: NextRequest, path: string, method = 'GET', body?: unknown): NextRequest {
  const url = new URL(request.url);
  url.pathname = `/api/${path}`;
  // No forwarding of credentials/Host, no HTTP proxying, no caller-supplied destination.
  return new NextRequest(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

class InvalidBody extends Error {}
async function readBody(request: NextRequest): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new InvalidBody('请求体必须为 JSON');
  }
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
    throw new InvalidBody('JSON 请求体过大或长度无效');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody('JSON 请求体不能为空');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new InvalidBody('JSON 请求体不能超过 32 KiB');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InvalidBody('请求体必须为 JSON 对象');
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof InvalidBody) throw error;
    throw new InvalidBody('JSON 请求体无效');
  } finally {
    reader.releaseLock();
  }
}

function validDetailUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validateRead(request: NextRequest, path: string): Response | null {
  const params = request.nextUrl.searchParams;
  for (const key of ['limit', 'page', 'pageSize']) {
    const value = params.get(key);
    if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
      return fail(400, `${key} 必须为正整数`);
    }
  }
  if (path === 'favorite') {
    const page = Number(params.get('page') ?? 1);
    const pageSize = Math.min(200, Number(params.get('pageSize') ?? 50));
    if (!Number.isSafeInteger((page - 1) * pageSize)) return fail(400, '分页偏移过大');
  }
  for (const key of ['baseDate', 'compareDate', 'crawlDate']) {
    const value = params.get(key);
    if (value !== null && value !== '' && (!/^\d{4}-\d{2}-\d{2}$/.test(value)
      || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))
      || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)) {
      return fail(400, `${key} 必须为有效的 YYYY-MM-DD 日期`);
    }
  }
  for (const key of ['areaMin', 'areaMax', 'totalPriceMin', 'totalPriceMax']) {
    const value = params.get(key);
    if (value !== null && (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(Number(value)))) {
      return fail(400, `${key} 必须为有限非负数字`);
    }
  }
  for (const [min, max] of [['areaMin', 'areaMax'], ['totalPriceMin', 'totalPriceMax']]) {
    if (params.has(min) && params.has(max) && Number(params.get(min)) > Number(params.get(max))) {
      return fail(400, '最小值不能大于最大值');
    }
  }
  const detailUrl = params.get('detailUrl');
  if (detailUrl !== null && !validDetailUrl(detailUrl)) return fail(400, 'detailUrl 必须是有效的房源 URL');
  return null;
}

function houseExists(detailUrl: string): boolean {
  const db = getDb(getDBPath());
  return Boolean(db.prepare(`
    SELECT 1 FROM house_listings WHERE detail_url = ? AND is_deleted = 0
    UNION ALL SELECT 1 FROM house_favorite WHERE detail_url = ? LIMIT 1
  `).get(detailUrl, detailUrl));
}

async function dispatch(request: NextRequest, context: Context): Promise<Response> {
  const denied = await authenticate(request);
  if (denied) return denied;
  const path = context.params.path.join('/');
  const read = Object.prototype.hasOwnProperty.call(reads, path) ? reads[path] : undefined;
  if (!read) return fail(404, '工具接口不在白名单中');
  const allowed = request.method === 'GET'
    || (path === 'favorite' && request.method === 'POST')
    || (path === 'listings/note' && request.method === 'PUT');
  if (!allowed) return fail(405, '工具接口不允许此方法');

  try {
    if (request.method === 'GET') {
      const invalid = validateRead(request, path);
      if (invalid) return invalid;
      if (path === 'listings/note') {
        const detailUrl = request.nextUrl.searchParams.get('detailUrl');
        if (!validDetailUrl(detailUrl)) return fail(400, 'detailUrl 必须是有效的房源 URL（最多 2048 字符）');
        await initDatabase(getDBPath());
        if (!houseExists(detailUrl)) return fail(404, '房源或收藏不存在');
        const response = await read(forwardedRequest(request, path));
        if (!response.ok) return response;
        const result = await response.json();
        return Response.json({ ...result, data: { detailUrl, note: result.note, updated_at: result.updated_at } });
      }
      return await read(forwardedRequest(request, path));
    }

    const body = await readBody(request);
    if (body.confirm !== true) return fail(400, '写入必须显式提供 confirm:true');
    if (!validDetailUrl(body.detailUrl)) return fail(400, 'detailUrl 必须是有效的房源 URL（最多 2048 字符）');
    const detailUrl = body.detailUrl;
    const fields = path === 'favorite' ? ['detailUrl', 'confirm'] : ['detailUrl', 'note', 'expectedNote', 'confirm'];
    if (Object.keys(body).some(key => !fields.includes(key))) return fail(400, '请求体包含不允许的字段');
    if (path === 'listings/note') {
      if (typeof body.note !== 'string' || body.note.length > MAX_NOTE_LENGTH) return fail(400, 'note 必须为字符串且不超过 10000 字符');
      if (body.expectedNote !== undefined && body.expectedNote !== null
        && (typeof body.expectedNote !== 'string' || body.expectedNote.length > MAX_NOTE_LENGTH)) {
        return fail(400, 'expectedNote 必须为 null 或不超过 10000 字符的字符串');
      }
    }
    await initDatabase(getDBPath());
    const db = getDb(getDBPath());

    if (path === 'favorite') {
      const listing = db.prepare(`
        SELECT * FROM house_listings WHERE detail_url = ? AND is_deleted = 0
        ORDER BY created_at DESC, id DESC LIMIT 1
      `).get(detailUrl);
      if (!listing) return fail(404, '未找到真实的未删除房源');
      const response = await favoritePost(forwardedRequest(request, path, 'POST', { listing }));
      if (!response.ok) return response;
      const saved = db.prepare(`
        SELECT f.*, n.note AS saved_note, n.updated_at AS note_updated_at
        FROM house_favorite f LEFT JOIN house_note n ON n.detail_url = f.detail_url
        WHERE f.detail_url = ?
      `).get(detailUrl) as Record<string, unknown> | undefined;
      if (!saved) return fail(500, '收藏写入读回验证失败');
      return Response.json({ success: true, data: { ...saved, note: saved.saved_note ?? saved.note ?? null } });
    }

    // Synchronous SQLite transaction keeps existence check, compare-and-set and readback atomic.
    // Calling the legacy async PUT here would introduce a race between the check and UPSERT.
    return db.transaction(() => {
      if (!houseExists(detailUrl)) return fail(404, '房源或收藏不存在');
      const current = db.prepare('SELECT note FROM house_note WHERE detail_url = ?')
        .get(detailUrl) as { note: string } | undefined;
      const expectedProvided = Object.prototype.hasOwnProperty.call(body, 'expectedNote');
      const currentNote = current?.note ?? null;
      if ((expectedProvided && body.expectedNote !== currentNote)
        || (!expectedProvided && currentNote !== null && currentNote !== body.note)) {
        return fail(409, '备注已变更，请先读取当前备注并提供 expectedNote');
      }
      const now = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
      db.prepare(`
        INSERT INTO house_note (detail_url, note, created_at, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(detail_url) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
      `).run(detailUrl, body.note, now, now);
      const saved = db.prepare('SELECT note, updated_at FROM house_note WHERE detail_url = ?')
        .get(detailUrl) as { note: string; updated_at: string } | undefined;
      if (!saved || saved.note !== body.note) throw new Error('Note readback failed');
      return Response.json({ success: true, data: { detailUrl, ...saved } });
    }).immediate();
  } catch (error) {
    if (error instanceof InvalidBody) return fail(400, error.message);
    // Do not expose request bodies, credentials, database paths or internal errors.
    return fail(500, '工具接口执行失败');
  }
}

async function handle(request: NextRequest, context: Context) {
  const response = await dispatch(request, context);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
export const PATCH = handle;
export const HEAD = handle;
export const OPTIONS = handle;
