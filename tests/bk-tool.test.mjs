import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, validateBaseURL, EXIT } from '../scripts/bk-tool.mjs';

const TOKEN = 'test-secret-not-a-real-token';
const detailUrl = 'https://jn.ke.com/ershoufang/123456789.html';
const task = status => ({ id: 'task-123', type: 'spider', status, params: {}, progress: { page: 1, maxPage: 10, totalSaved: 2 } });
const response = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
async function run(args, responses = [], overrides = {}) {
  let out = '', err = '';
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: new URL(url), ...options, json: options.body === undefined ? undefined : JSON.parse(options.body) });
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.match(new URL(url).pathname, /^\/api\/agent\//);
    assert.equal(new URL(url).origin, 'http://127.0.0.1:3799');
    const next = responses.shift();
    assert.notEqual(next, undefined, 'unexpected request');
    return typeof next === 'function' ? next(url, options) : next;
  };
  const exitCode = await main(args, {
    env: { BK_TOOL_TOKEN: TOKEN }, fetchImpl,
    stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } }, ...overrides,
  });
  assert.equal(out.trim().split('\n').length, 1, 'stdout is exactly one JSON value');
  assert.ok(!out.includes(TOKEN) && !err.includes(TOKEN), 'token must not leak');
  return { exitCode, output: JSON.parse(out), err, calls };
}

test('import is inert and help needs no token or network', async () => {
  const modulePath = new URL('../scripts/bk-tool.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(modulePath)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  const help = await run(['--help'], [], { env: {} });
  assert.equal(help.exitCode, 0);
  assert.ok(help.output.commands['spider wait']);
});

test('actual executable emits JSON and nonzero error without token', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/bk-tool.mjs', import.meta.url)), 'spider', 'list'], {
    env: { ...process.env, BK_TOOL_TOKEN: '', BK_TOOL_URL: 'http://127.0.0.1:3799' }, encoding: 'utf8',
  });
  assert.equal(result.status, EXIT.USAGE);
  assert.equal(JSON.parse(result.stdout).code, 'USAGE');
});

test('only literal loopback origins allowed, no normalized-away paths/components', () => {
  for (const origin of ['http://localhost:3799', 'http://127.0.0.1:3799/', 'https://[::1]:3799']) assert.ok(validateBaseURL(origin));
  for (const origin of [
    'https://example.com', 'http://127.0.0.2:3799', 'http://2130706433:3799', 'http://127.1:3799',
    'http://user:pass@localhost:3799', 'http://localhost:3799/api', 'http://localhost:3799/..',
    'http://localhost:3799/?x=1', 'http://localhost:3799/#x', 'http://localhost:3799?',
    'http://localhost:3799#', 'http://localhost:99999', 'http://localhost:3799\\evil',
  ]) assert.throws(() => validateBaseURL(origin), undefined, origin);
});

test('invalid URL/token/CLI options fail before request', async () => {
  for (const env of [{}, { BK_TOOL_TOKEN: 'bad\ntoken' }, { BK_TOOL_TOKEN: TOKEN, BK_TOOL_URL: 'https://remote.example' }]) {
    const result = await run(['spider', 'list'], [], { env });
    assert.equal(result.exitCode, EXIT.USAGE);
    assert.equal(result.calls.length, 0);
  }
  for (const args of [
    ['spider', 'list', '--token', TOKEN], ['spider', 'list', '--limit', 'NaN'],
    ['spider', 'list', '--limit', '1', '--limit', '2'], ['spider', 'status', '--task-id', '../settings'],
    ['listings', 'query', '--community', 'x', '--area-min', '100', '--area-max', '90'],
    ['listings', 'query', '--community', 'x', '--date', '2026-02-30'],
    ['note', 'set', '--detail-url', detailUrl], ['favorite', 'list', '--confirm'],
    ['spider', 'start', '--host', 'https://jn.ke.com', '--city', '济南市', '--keyword', 'x'],
    ['spider', 'start', '--host', 'https://jn.ke.com', '--keyword', 'x', '--idempotency-key', 'not-uuid'],
  ]) {
    const result = await run(args);
    assert.equal(result.exitCode, EXIT.USAGE, args.join(' '));
    assert.equal(result.calls.length, 0);
  }
});

test('HTTP, API, malformed JSON and network failures are nonzero and sanitized', async () => {
  const cases = [
    [response({ error: TOKEN }, 401), 'HTTP'],
    [response({ success: false, error: TOKEN }), 'API'],
    [new Response('not JSON'), 'PROTOCOL'],
    [response({ data: [] }), 'PROTOCOL'],
    [() => { throw new Error(TOKEN); }, 'NETWORK'],
  ];
  for (const [res, code] of cases) {
    const result = await run(['spider', 'list'], [res]);
    assert.equal(result.exitCode, EXIT.ERROR);
    assert.equal(result.output.code, code);
    assert.notEqual(result.err, '');
  }
});

test('all redirects refused without following Location or forwarding bearer', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const result = await run(['spider', 'list'], [new Response(null, { status, headers: { Location: 'https://evil.example/steal' } })]);
    assert.equal(result.output.code, 'REDIRECT');
    assert.equal(result.exitCode, EXIT.ERROR);
    assert.equal(result.calls.length, 1);
  }
});

test('timeout bounds uncooperative fetch and body decoding, aborts request', async () => {
  for (const res of [() => new Promise(() => {}), () => ({ status: 200, ok: true, json: () => new Promise(() => {}) })]) {
    const result = await run(['spider', 'list', '--timeout', '10'], [res]);
    assert.equal(result.exitCode, EXIT.TIMEOUT);
    assert.equal(result.output.code, 'TIMEOUT');
    assert.equal(result.calls[0].signal.aborted, true);
  }
});

test('community commands preserve keyword/city and real price units', async () => {
  for (const action of ['search', 'stats']) {
    const result = await run(['community', action, '--keyword', '尊 & 花园', '--city', '济南市', '--limit', '20'], [response({ success: true, data: [] })]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.calls[0].url.pathname, `/api/agent/community/${action}`);
    assert.equal(result.calls[0].url.searchParams.get('keyword'), '尊 & 花园');
    assert.equal(result.calls[0].url.searchParams.get('city'), '济南市');
    assert.equal(result.output.price_units.unit_price, '万/㎡');
  }
});

test('query first gets latest exact-scope date then sends filters and pagination', async () => {
  const result = await run(['listings', 'query', '--community', '济南尊', '--city', '济南市', '--house-type', '3室', '--area-min', '90.5', '--area-max', '140', '--total-price-min', '200', '--total-price-max', '400', '--order-by', 'total_price', '--order', 'desc', '--page', '2', '--page-size', '20'], [
    response({ success: true, dates: ['2026-10-01', '2026-11-01', '2026-09-01'] }),
    response({ success: true, data: [{ total_price: 300, unit_price: 3 }], total: 21 }),
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.calls[0].url.pathname, '/api/agent/listings/dates');
  for (const call of result.calls) {
    assert.equal(call.url.searchParams.get('exactCommunity'), 'true');
    assert.equal(call.url.searchParams.get('community'), '济南尊');
    assert.equal(call.url.searchParams.get('city'), '济南市');
  }
  const q = result.calls[1].url.searchParams;
  for (const [key, value] of Object.entries({ crawlDate: '2026-11-01', houseType: '3室', areaMin: '90.5', areaMax: '140', totalPriceMin: '200', totalPriceMax: '400', orderBy: 'total_price', order: 'desc', page: '2', pageSize: '20' })) assert.equal(q.get(key), value);
  assert.equal(result.output.actualDate, '2026-11-01');
  assert.equal(result.output.price_units.total_price, '万');
  assert.equal(result.output.data[0].total_price, 300);
});

test('explicit date skips dates; no dates never falls back to all-history query', async () => {
  const explicit = await run(['listings', 'query', '--community', 'x', '--date', '2026-11-01'], [response({ success: true, data: [] })]);
  assert.equal(explicit.calls.length, 1);
  assert.equal(explicit.calls[0].url.pathname, '/api/agent/listings/query');
  const empty = await run(['listings', 'query', '--community', 'x'], [response({ success: true, dates: [] })]);
  assert.equal(empty.calls.length, 1);
  assert.equal(empty.output.actualDate, null);
  assert.deepEqual(empty.output.data, []);
  const failed = await run(['listings', 'query', '--community', 'x'], [response({ success: false }, 500)]);
  assert.equal(failed.exitCode, EXIT.ERROR);
  assert.equal(failed.calls.length, 1);
});

test('dates/history/expired/favorite list use real API parameter names', async () => {
  const dates = await run(['listings', 'dates', '--community', 'x'], [response({ success: true, dates: [] })]);
  assert.equal(dates.calls[0].url.searchParams.get('exactCommunity'), 'true');
  const history = await run(['listings', 'history', '--detail-url', detailUrl], [response({ success: true, data: [] })]);
  assert.equal(history.calls[0].url.pathname, '/api/agent/listings/price-history');
  assert.equal(history.calls[0].url.searchParams.get('detailUrl'), detailUrl);
  const expired = await run(['listings', 'expired', '--community', 'x'], [response({ success: true, dates: ['2026-11-01'] }), response({ success: true, data: [], baseDate: '2026-11-01' })]);
  assert.equal(expired.calls[1].url.searchParams.get('baseDate'), '2026-11-01');
  const favorites = await run(['favorite', 'list', '--community', 'x', '--page', '2', '--page-size', '20'], [response({ success: true, data: [], page: 2, pageSize: 20 })]);
  assert.equal(favorites.calls[0].url.pathname, '/api/agent/favorite');
  assert.equal(favorites.calls[0].url.searchParams.get('pageSize'), '20');
});

test('favorite without confirm never writes; confirmed facade payload has only detailUrl', async () => {
  const preview = await run(['favorite', 'add', '--detail-url', detailUrl]);
  assert.equal(preview.output.preview, true);
  assert.equal(preview.calls.length, 0);
  const added = await run(['favorite', 'add', '--detail-url', detailUrl, '--confirm'], [response({ success: true, id: 1 })]);
  assert.equal(added.calls[0].method, 'POST');
  assert.deepEqual(added.calls[0].json, { detailUrl, confirm: true });
});

test('note preview only reads; confirmed set sends previously fetched expectedNote including null', async () => {
  const preview = await run(['note', 'set', '--detail-url', detailUrl, '--note', 'new'], [response({ success: true, note: 'old' })]);
  assert.equal(preview.calls.length, 1);
  assert.equal(preview.calls[0].method, 'GET');
  assert.equal(preview.output.request.body.expectedNote, 'old');
  for (const expectedNote of ['old', null]) {
    const result = await run(['note', 'set', '--detail-url', detailUrl, '--note', '', '--confirm'], [response({ success: true, note: expectedNote }), response({ success: true })]);
    assert.deepEqual(result.calls[1].json, { detailUrl, note: '', expectedNote, confirm: true });
    assert.equal(result.calls[1].method, 'PUT');
  }
  const missing = await run(['note', 'set', '--detail-url', detailUrl, '--note', 'new', '--confirm'], [response({ success: true })]);
  assert.equal(missing.output.code, 'PROTOCOL');
  assert.equal(missing.calls.length, 1);
});

test('note conflict is nonzero and does not retry/overwrite', async () => {
  const result = await run(['note', 'set', '--detail-url', detailUrl, '--note', 'new', '--confirm'], [response({ success: true, note: 'old' }), response({ success: false, error: 'conflict' }, 409)]);
  assert.equal(result.exitCode, EXIT.ERROR);
  assert.equal(result.calls.length, 2);
});

test('spider start maps exact city from sanitized settings, previews or returns immediately', async () => {
  const settings = () => response({ success: true, data: { cityHostMap: { '济南市': 'https://jn.ke.com' } } });
  const preview = await run(['spider', 'start', '--city', '济南市', '--keyword', '济南尊'], [settings()]);
  assert.equal(preview.calls.length, 1);
  assert.equal(preview.calls[0].url.pathname, '/api/agent/settings');
  assert.equal(preview.output.preview, true);
  assert.deepEqual(preview.output.request.body.params, { host: 'https://jn.ke.com', sug: '济南尊' });
  const key = '550e8400-e29b-41d4-a716-446655440000';
  const started = await run(['spider', 'start', '--city', '济南市', '--keyword', '济南尊', '--house-id', '123', '--max-page', '10', '--speed-mode', 'normal', '--idempotency-key', key, '--confirm'], [settings(), response({ success: true, data: task('queued') }, 201)]);
  assert.equal(started.exitCode, 0);
  assert.equal(started.calls.length, 2);
  assert.equal(started.output.taskId, 'task-123');
  assert.deepEqual(started.calls[1].json, { type: 'spider', params: { host: 'https://jn.ke.com', sug: '济南尊', houseId: '123', maxPage: 10, speedMode: 'normal' }, idempotencyKey: key });
  const unknown = await run(['spider', 'start', '--city', '济南', '--keyword', 'x'], [settings()]);
  assert.equal(unknown.exitCode, EXIT.USAGE);
  assert.equal(unknown.calls.length, 1);
});

test('spider host start preview has no HTTP request and rejects arbitrary target', async () => {
  const result = await run(['spider', 'start', '--host', 'https://jn.ke.com', '--keyword', 'x']);
  assert.equal(result.calls.length, 0);
  assert.equal(result.output.preview, true);
  for (const host of ['http://jn.ke.com', 'https://evil.example', 'https://jn.ke.com/path', 'https://user@jn.ke.com']) {
    const bad = await run(['spider', 'start', '--host', host, '--keyword', 'x']);
    assert.equal(bad.exitCode, EXIT.USAGE);
  }
});

test('spider active list and status failed/cancelled are successful queries', async () => {
  const list = await run(['spider', 'list', '--active', '--limit', '20'], [response({ success: true, data: [] })]);
  assert.equal(list.calls[0].url.searchParams.get('active'), 'true');
  assert.equal(list.calls[0].url.searchParams.get('limit'), '20');
  for (const status of ['failed', 'cancelled', 'waiting_user']) {
    const result = await run(['spider', 'status', '--task-id', 'task-123'], [response({ success: true, data: task(status) })]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.output.data.status, status);
  }
});

test('task event pages preserve nextCursor/hasMore and resume with after', async () => {
  const page = (ids, nextCursor, hasMore) => response({ success: true, data: ids.map(id => ({ id, taskId: 'task-123', type: 'log', data: 'untrusted log', timestamp: '2026-11-01T00:00:00Z' })), nextCursor, hasMore, taskStatus: 'running' });
  const first = await run(['spider', 'logs', '--task-id', 'task-123', '--after', '0', '--limit', '2'], [page([1, 2], 2, true)]);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].url.pathname, '/api/agent/tasks/task-123/events');
  assert.equal(first.output.nextCursor, 2);
  assert.equal(first.output.hasMore, true);
  const second = await run(['spider', 'logs', '--task-id', 'task-123', '--after', String(first.output.nextCursor), '--limit', '2'], [page([3], 3, false)]);
  assert.equal(second.calls[0].url.searchParams.get('after'), '2');
  assert.equal(second.output.nextCursor, 3);
  const bad = await run(['spider', 'logs', '--task-id', 'task-123', '--after', '2'], [page([2], 2, true)]);
  assert.equal(bad.output.code, 'PROTOCOL');
});

test('cancel needs confirm; repeated confirmed cancellation is idempotent and never starts', async () => {
  const preview = await run(['spider', 'cancel', '--task-id', 'task-123']);
  assert.equal(preview.calls.length, 0);
  assert.equal(preview.output.preview, true);
  for (let i = 0; i < 2; i++) {
    const result = await run(['spider', 'cancel', '--task-id', 'task-123', '--confirm'], [response({ success: true, data: task('cancelled') })]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.calls[0].method, 'POST');
    assert.equal(result.calls[0].url.pathname, '/api/agent/tasks/task-123/cancel');
  }
});

test('bounded wait retains taskId/current status; later wait queries same task only', async () => {
  let now = 0;
  const clock = { now: () => now, sleep: async ms => { now += ms; } };
  const result = await run(['spider', 'wait', '--task-id', 'task-123', '--timeout', '25', '--interval', '10'], [
    response({ success: true, data: task('running') }), response({ success: true, data: task('waiting_user') }), response({ success: true, data: task('waiting_user') }),
  ], clock);
  assert.equal(result.exitCode, EXIT.TIMEOUT);
  assert.equal(result.output.taskId, 'task-123');
  assert.equal(result.output.status, 'waiting_user');
  assert.equal(result.output.timedOut, true);
  assert.equal(now, 25);
  assert.equal(result.calls.length, 3);
  assert.ok(result.calls.every(c => c.method === 'GET' && c.url.pathname === '/api/agent/tasks/task-123'));
  const resumed = await run(['spider', 'wait', '--task-id', result.output.taskId], [response({ success: true, data: task('succeeded') })], clock);
  assert.equal(resumed.exitCode, 0);
  assert.equal(resumed.calls.length, 1);
});

test('wait total deadline also bounds first hung request and reports unknown status', async () => {
  const result = await run(['spider', 'wait', '--task-id', 'task-123', '--timeout', '10'], [() => new Promise(() => {})]);
  assert.equal(result.exitCode, EXIT.TIMEOUT);
  assert.equal(result.output.code, 'WAIT_TIMEOUT');
  assert.equal(result.output.status, 'unknown');
  assert.equal(result.output.taskId, 'task-123');
});

test('terminal wait results have explicit status and distinct exit codes, never restart', async () => {
  for (const [status, code] of [['succeeded', 0], ['failed', EXIT.FAILED], ['cancelled', EXIT.CANCELLED]]) {
    const result = await run(['spider', 'wait', '--task-id', 'task-123'], [response({ success: true, data: task(status) })]);
    assert.equal(result.exitCode, code);
    assert.equal(result.output.status, status);
    assert.equal(result.output.success, code === 0);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].method, 'GET');
  }
});

test('status/cancel/wait reject a response for a different task', async () => {
  for (const action of ['status', 'cancel', 'wait']) {
    const args = ['spider', action, '--task-id', 'task-123', ...(action === 'cancel' ? ['--confirm'] : [])];
    const result = await run(args, [response({ success: true, data: { ...task('succeeded'), id: 'other-task' } })]);
    assert.equal(result.exitCode, EXIT.ERROR);
    assert.equal(result.output.code, 'PROTOCOL');
    assert.equal(result.calls.length, 1);
  }
});

test('JSON-escaped token values are redacted before serialization', async () => {
  const result = await run(['spider', 'list'], [], {
    env: { BK_TOOL_TOKEN: 'secret"quoted' },
    fetchImpl: async () => response({ success: true, data: [], value: 'secret"quoted' }),
  });
  assert.equal(result.output.value, '[REDACTED]');
});

test('even unexpected echoed token in successful API data is redacted', async () => {
  const result = await run(['spider', 'list'], [response({ success: true, data: [], unexpected: TOKEN })]);
  assert.equal(result.output.unexpected, '[REDACTED]');
});
