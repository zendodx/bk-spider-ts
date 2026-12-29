#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, TIMEOUT: 3, FAILED: 4, CANCELLED: 5 });
const PRICE_UNITS = Object.freeze({ total_price: '万', unit_price: '万/㎡', area: '㎡' });
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const STATUSES = new Set(['queued', 'running', 'waiting_user', 'cancelling', ...TERMINAL]);
const COMMANDS = {
  'community search': ['keyword', 'city', 'limit'],
  'community stats': ['keyword', 'city', 'limit'],
  'listings dates': ['community', 'city'],
  'listings query': ['community', 'city', 'date', 'house-type', 'area-min', 'area-max', 'total-price-min', 'total-price-max', 'order-by', 'order', 'page', 'page-size'],
  'listings history': ['detail-url'],
  'listings expired': ['community', 'city', 'date', 'house-type', 'area-min', 'area-max', 'order-by', 'order', 'limit'],
  'favorite list': ['community', 'detail-url', 'page', 'page-size'],
  'favorite add': ['detail-url', 'confirm'],
  'note get': ['detail-url'],
  'note set': ['detail-url', 'note', 'confirm'],
  'spider start': ['host', 'city', 'keyword', 'house-id', 'max-page', 'speed-mode', 'idempotency-key', 'confirm'],
  'spider list': ['active', 'limit'],
  'spider status': ['task-id'],
  'spider logs': ['task-id', 'after', 'limit'],
  'spider cancel': ['task-id', 'confirm'],
  'spider wait': ['task-id', 'interval'],
};
const BOOLEAN_OPTIONS = new Set(['confirm', 'active', 'help']);

class ToolError extends Error {
  constructor(message, code = 'ERROR', exitCode = EXIT.ERROR) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}
function usage(message) { throw new ToolError(message, 'USAGE', EXIT.USAGE); }
function protocol(message) { throw new ToolError(message, 'PROTOCOL'); }
function required(v, name, allowEmpty = false) {
  if (typeof v[name] !== 'string' || (!allowEmpty && !v[name].trim())) usage(`需要 --${name}`);
  return allowEmpty ? v[name] : v[name].trim();
}
function number(v, name, fallback, min, max, integer = true) {
  if (v[name] === undefined) return fallback;
  const raw = v[name];
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) usage(`--${name} 必须为有效数字`);
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isSafeInteger(n)) || n < min || n > max) {
    usage(`--${name} 范围为 ${min} 到 ${max}${integer ? '（整数）' : ''}`);
  }
  return n;
}
function choice(v, name, allowed, fallback) {
  const value = v[name] ?? fallback;
  if (value !== undefined && !allowed.includes(value)) usage(`--${name} 必须为 ${allowed.join(', ')}`);
  return value;
}
function date(v) {
  if (v.date === undefined) return undefined;
  const d = v.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) {
    usage('--date 必须为有效 YYYY-MM-DD 日期');
  }
  return d;
}

/** Only literal local origins are allowed; reject even normalized-away URL components. */
export function validateBaseURL(raw = 'http://127.0.0.1:3799') {
  if (typeof raw !== 'string' || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/.test(raw)) {
    usage('BK_TOOL_URL 仅支持 loopback HTTP/HTTPS origin；禁止远端、userinfo、路径、query 和 hash');
  }
  let url;
  try { url = new URL(raw); } catch { usage('BK_TOOL_URL 无效'); }
  return url.origin;
}

export function createClient({ baseURL, token, fetchImpl = globalThis.fetch, timeout = 15000 }) {
  const origin = validateBaseURL(baseURL);
  if (typeof token !== 'string' || !token.trim() || /[\s\x00-\x1f\x7f]/.test(token)) {
    usage('请由用户通过环境变量设置有效 BK_TOOL_TOKEN，不接受命令行令牌');
  }
  return async function request(path, { query = {}, method = 'GET', body, timeoutMs = timeout } = {}) {
    if (!/^\/api\/agent\/[a-zA-Z0-9/_-]+$/.test(path) || path.includes('//')) usage('请求路径不在 agent 范围');
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const controller = new AbortController();
    let timer;
    const timeoutError = new ToolError('请求超时；写入结果可能未知，请查询状态而非自动重试', 'TIMEOUT', EXIT.TIMEOUT);
    try {
      // The race also bounds body reading and mock/custom fetch implementations that ignore abort.
      const work = (async () => {
        const response = await fetchImpl(url, {
          method, redirect: 'manual', signal: controller.signal,
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        if (response.status >= 300 && response.status < 400) {
          throw new ToolError('拒绝重定向；令牌不会转发到其他地址', 'REDIRECT');
        }
        if (!response.ok) throw new ToolError(`HTTP ${response.status} 请求失败`, 'HTTP');
        let payload;
        try { payload = await response.json(); } catch { protocol('服务未返回有效 JSON'); }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.success !== 'boolean') {
          protocol('服务响应缺少 success 契约');
        }
        if (!payload.success) throw new ToolError('API 返回 success=false，请检查服务状态与参数', 'API');
        return payload;
      })();
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(timeoutError); }, timeoutMs);
      });
      return await Promise.race([work, deadline]);
    } catch (error) {
      if (controller.signal.aborted) throw timeoutError;
      if (error instanceof ToolError) throw error;
      throw new ToolError('网络请求失败，请检查本地服务是否启动', 'NETWORK');
    } finally {
      clearTimeout(timer);
    }
  };
}

function parse(argv) {
  const options = Object.fromEntries([...new Set([...Object.values(COMMANDS).flat(), 'timeout', 'help'])]
    .map(name => [name, { type: BOOLEAN_OPTIONS.has(name) ? 'boolean' : 'string' }]));
  let parsed;
  try { parsed = parseArgs({ args: argv, options, strict: true, allowPositionals: true, tokens: true }); }
  catch { usage('无效参数；使用 --help 查看命令，令牌只能通过环境变量传入'); }
  const seen = new Set();
  for (const t of parsed.tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) usage(`参数 --${t.name} 不可重复`);
    seen.add(t.name);
  }
  if (parsed.values.help) return { help: true };
  const command = parsed.positionals.join(' ');
  if (!Object.hasOwn(COMMANDS, command)) usage('需要有效的两段命令；使用 --help 查看');
  const allowed = new Set([...COMMANDS[command], 'timeout']);
  for (const key of Object.keys(parsed.values)) if (!allowed.has(key)) usage(`命令 ${command} 不支持 --${key}`);
  return { command, v: parsed.values };
}
function taskFrom(payload, expectedId) {
  const task = payload.data;
  if (!task || typeof task.id !== 'string' || !STATUSES.has(task.status) || (expectedId !== undefined && task.id !== expectedId)) protocol('任务响应无效或任务 ID 不匹配');
  return task;
}
function taskPath(v) {
  const id = required(v, 'task-id');
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) usage('--task-id 格式无效');
  return `/api/agent/tasks/${id}`;
}
function exactScope(v) {
  return { community: required(v, 'community'), city: v.city?.trim(), exactCommunity: true };
}
function pagination(v, max = 200) {
  return { page: number(v, 'page', 1, 1, 1000000), pageSize: number(v, 'page-size', 50, 1, max) };
}
function filters(v, expired = false) {
  const query = {
    houseType: v['house-type'],
    areaMin: number(v, 'area-min', undefined, 0, 1000000, false),
    areaMax: number(v, 'area-max', undefined, 0, 1000000, false),
    totalPriceMin: number(v, 'total-price-min', undefined, 0, 1000000000, false),
    totalPriceMax: number(v, 'total-price-max', undefined, 0, 1000000000, false),
    orderBy: choice(v, 'order-by', ['unit_price', 'total_price', 'area', expired ? 'last_seen_date' : 'created_at'], expired ? 'last_seen_date' : 'unit_price'),
    order: choice(v, 'order', ['asc', 'desc'], expired ? 'desc' : 'asc'),
  };
  for (const [min, max] of [['areaMin', 'areaMax'], ['totalPriceMin', 'totalPriceMax']]) {
    if (query[min] !== undefined && query[max] !== undefined && query[min] > query[max]) usage(`${min} 不可大于 ${max}`);
  }
  return query;
}
async function latestDate(request, scope) {
  const payload = await request('/api/agent/listings/dates', { query: scope });
  const dates = payload.dates ?? payload.data;
  if (!Array.isArray(dates) || dates.some(d => typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d))) protocol('采集日期响应无效');
  return [...dates].sort().at(-1) ?? null;
}
function priced(payload, metadata = {}) {
  return { ...payload, price_units: PRICE_UNITS, ...metadata };
}
function preview(method, path, body) {
  return { success: true, preview: true, requiresConfirm: true, request: { method, path, body } };
}

async function dispatch(command, v, request, deps, timeout) {
  if (command.startsWith('community ')) {
    const action = command.split(' ')[1];
    const limit = number(v, 'limit', action === 'search' ? 30 : 200, 1, action === 'search' ? 100 : 1000);
    return { output: priced(await request(`/api/agent/community/${action}`, { query: { keyword: v.keyword, city: v.city, limit } })) };
  }
  if (command === 'listings dates') return { output: await request('/api/agent/listings/dates', { query: exactScope(v) }) };
  if (command === 'listings query' || command === 'listings expired') {
    const scope = exactScope(v);
    const expired = command.endsWith('expired');
    const query = { ...scope, ...filters(v, expired), ...(expired ? { limit: number(v, 'limit', 500, 1, 2000) } : pagination(v, 1000)) };
    const actualDate = date(v) ?? await latestDate(request, scope);
    if (!actualDate) return { output: priced({ success: true, data: [], total: 0 }, { actualDate: null, scope, reason: '没有可用采集日期' }) };
    query[expired ? 'baseDate' : 'crawlDate'] = actualDate;
    const payload = await request(`/api/agent/listings/${expired ? 'expired' : 'query'}`, { query });
    return { output: priced(payload, { actualDate, scope, filters: query }) };
  }
  if (command === 'listings history') {
    return { output: priced(await request('/api/agent/listings/price-history', { query: { detailUrl: required(v, 'detail-url') } })) };
  }
  if (command === 'favorite list') {
    return { output: priced(await request('/api/agent/favorite', { query: { community: v.community, detailUrl: v['detail-url'], ...pagination(v) } })) };
  }
  if (command === 'favorite add') {
    const body = { detailUrl: required(v, 'detail-url'), confirm: true };
    return { output: v.confirm ? await request('/api/agent/favorite', { method: 'POST', body }) : preview('POST', '/api/agent/favorite', body) };
  }
  if (command.startsWith('note ')) {
    const detailUrl = required(v, 'detail-url');
    const note = command === 'note set' ? required(v, 'note', true) : undefined;
    const current = await request('/api/agent/listings/note', { query: { detailUrl } });
    if (command === 'note get') return { output: current };
    const expectedNote = Object.hasOwn(current, 'note') ? current.note : current.data?.note;
    if (expectedNote !== null && typeof expectedNote !== 'string') protocol('备注响应缺少 note；拒绝覆盖');
    const body = { detailUrl, note, expectedNote, confirm: true };
    return { output: v.confirm ? await request('/api/agent/listings/note', { method: 'PUT', body }) : preview('PUT', '/api/agent/listings/note', body) };
  }
  if (command === 'spider start') {
    const sug = required(v, 'keyword');
    if (Boolean(v.host) === Boolean(v.city)) usage('--host 和 --city 必须且只能提供一个');
    const maxPage = number(v, 'max-page', undefined, 1, 500);
    const speedMode = choice(v, 'speed-mode', ['slow', 'normal', 'fast']);
    const key = v['idempotency-key'];
    if (key !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) usage('--idempotency-key 必须为 UUID');
    let host = v.host?.trim();
    if (!host) {
      const settings = await request('/api/agent/settings');
      const map = settings.data?.cityHostMap;
      const city = required(v, 'city');
      if (!map || typeof map !== 'object' || !Object.hasOwn(map, city) || typeof map[city] !== 'string') usage('城市未在 cityHostMap 配置；请使用准确城市名或明确 --host');
      host = map[city];
    }
    if (!/^https:\/\/[a-z0-9-]+\.ke\.com\/?$/.test(host)) usage('采集 host 必须为 HTTPS 贝壳城市 origin');
    const params = { host, sug, ...(v['house-id'] !== undefined && { houseId: required(v, 'house-id') }), ...(maxPage !== undefined && { maxPage }), ...(speedMode !== undefined && { speedMode }) };
    const body = { type: 'spider', params, ...(key !== undefined && { idempotencyKey: key }) };
    if (!v.confirm) return { output: preview('POST', '/api/agent/tasks', body) };
    const payload = await request('/api/agent/tasks', { method: 'POST', body });
    const task = taskFrom(payload);
    return { output: { ...payload, taskId: task.id } };
  }
  if (command === 'spider list') {
    return { output: await request('/api/agent/tasks', { query: { ...(v.active && { active: true }), limit: number(v, 'limit', 20, 1, 200) } }) };
  }
  const path = taskPath(v);
  const taskId = required(v, 'task-id');
  if (command === 'spider logs') {
    const after = number(v, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = number(v, 'limit', 200, 1, 1000);
    const payload = await request(`${path}/events`, { query: { after, limit } });
    if (!Array.isArray(payload.data) || !Number.isSafeInteger(payload.nextCursor) || payload.nextCursor < after || typeof payload.hasMore !== 'boolean' || !STATUSES.has(payload.taskStatus)) protocol('事件分页响应无效');
    let cursor = after;
    for (const event of payload.data) {
      if (!Number.isSafeInteger(event.id) || event.id <= cursor || event.taskId !== taskId) protocol('事件游标非单调或任务不匹配');
      cursor = event.id;
    }
    if (payload.nextCursor < cursor || (payload.hasMore && payload.nextCursor <= after)) protocol('事件游标无法推进');
    return { output: { ...payload, taskId, after } };
  }
  if (command === 'spider cancel') {
    if (!v.confirm) return { output: preview('POST', `${path}/cancel`, undefined) };
    const payload = await request(`${path}/cancel`, { method: 'POST' });
    taskFrom(payload, taskId);
    return { output: { ...payload, taskId } };
  }
  if (command === 'spider status') {
    const payload = await request(path);
    taskFrom(payload, taskId);
    return { output: { ...payload, taskId } };
  }
  // wait never starts/restarts a task. Timeout is a total wall-clock budget, in milliseconds.
  const interval = number(v, 'interval', 1000, 10, 60000);
  const now = deps.now ?? Date.now;
  const pause = deps.sleep ?? sleep;
  const deadline = now() + timeout;
  let task = null;
  const timedOut = () => ({ exitCode: EXIT.TIMEOUT, output: { success: false, code: 'WAIT_TIMEOUT', taskId, status: task?.status ?? 'unknown', data: task, timedOut: true, resumable: true } });
  while (now() < deadline) {
    let payload;
    try { payload = await request(path, { timeoutMs: Math.max(1, deadline - now()) }); }
    catch (error) { if (error.code === 'TIMEOUT') return timedOut(); throw error; }
    task = taskFrom(payload, taskId);
    if (TERMINAL.has(task.status)) {
      const exitCode = task.status === 'failed' ? EXIT.FAILED : task.status === 'cancelled' ? EXIT.CANCELLED : EXIT.OK;
      return { exitCode, output: { ...payload, success: exitCode === EXIT.OK, taskId, status: task.status } };
    }
    if (now() >= deadline) return timedOut();
    await pause(Math.min(interval, deadline - now()));
  }
  return timedOut();
}

/** Injectable I/O and transport keep imports inert and tests isolated from the user's DB. */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const token = env.BK_TOOL_TOKEN;
  const redact = text => token ? text.split(token).join('[REDACTED]') : text;
  const emit = output => stdout.write(`${redact(JSON.stringify(output, (_key, value) => typeof value === 'string' ? redact(value) : value))}\n`);
  try {
    const parsed = parse(argv);
    if (parsed.help) {
      emit({ success: true, commands: COMMANDS, environment: { BK_TOOL_URL: 'http://127.0.0.1:3799 (仅 loopback)', BK_TOOL_TOKEN: '用户设置；禁止命令行传入' }, options: { timeout: '毫秒：请求默认15000，wait总时限默认60000，最大300000', interval: 'wait轮询间隔毫秒，默认1000' }, price_units: PRICE_UNITS, exitCodes: EXIT });
      return EXIT.OK;
    }
    const timeout = number(parsed.v, 'timeout', parsed.command === 'spider wait' ? 60000 : 15000, 1, 300000);
    const request = createClient({ baseURL: env.BK_TOOL_URL, token, fetchImpl: deps.fetchImpl, timeout });
    const result = await dispatch(parsed.command, parsed.v, request, deps, timeout);
    emit(result.output);
    return result.exitCode ?? EXIT.OK;
  } catch (error) {
    const safe = error instanceof ToolError ? error : new ToolError('CLI 内部错误', 'INTERNAL');
    const output = { success: false, code: safe.code, error: safe.message, exitCode: safe.exitCode };
    emit(output);
    stderr.write(`${redact(safe.message)}\n`);
    return safe.exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
