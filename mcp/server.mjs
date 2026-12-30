#!/usr/bin/env node
/**
 * BK找房 MCP Server（stdio）
 *
 * 将本地采集的贝壳找房数据以 MCP（Model Context Protocol）工具形式开放给外部
 * AI 客户端（Claude Desktop / Cursor / Cline / 任意 MCP host）。
 *
 * 接入方式（以 Claude Desktop / Cursor 的 mcpServers 配置为例）：
 *   {
 *     "mcpServers": {
 *       "bk-spider": {
 *         "command": "node",
 *         "args": ["/path/to/bk_spider_ts/mcp/server.mjs"]
 *       }
 *     }
 *   }
 *
 * 环境变量：
 *   DB_PATH   — SQLite 数据库路径（默认 ~/bk_spider_data/bk_spider.db）
 *
 * 说明：
 *   - 直接以只读方式访问本地 SQLite，无需 Web 应用运行；
 *   - 只读工具，不提供任何写操作；
 *   - 单价 DB 存储单位为「万/㎡」，对外统一换算为「元/㎡」。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// ─── 日志（客户端不透传 stderr，崩溃原因落盘便于排查） ────────────────────────

const DB_PATH = process.env.DB_PATH || path.join(os.homedir(), 'bk_spider_data', 'bk_spider.db');
const SETTINGS_PATH = process.env.MCP_SETTINGS_PATH || path.join(os.homedir(), 'bk_spider_data', 'settings.json');
const LOG_PATH = process.env.MCP_LOG_PATH || path.join(os.homedir(), 'bk_spider_data', 'mcp-server.log');

/** MCP 开关：读取系统设置（每次工具调用实时校验，关闭后立即生效，无需重启客户端） */
function isMcpEnabled() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    return s.mcpEnabled !== false;
  } catch {
    return true; // 无配置文件/解析失败时默认开启
  }
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG_PATH, line); } catch { /* 日志失败不影响服务 */ }
  console.error(`[bk-mcp] ${msg}`);
}

process.on('uncaughtException', (e) => {
  log(`未捕获异常: ${e.stack ?? e.message ?? e}`);
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  log(`未处理的 Promise 拒绝: ${e?.stack ?? e}`);
  process.exit(1);
});

// ─── 数据库（只读；better-sqlite3 不可用时回退 Node 内置 node:sqlite） ───────

let db;
let driver;

async function openDatabase() {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`数据库文件不存在: ${DB_PATH}（可用环境变量 DB_PATH 指定）`);
  }
  // 1) better-sqlite3（与 Web 端一致）
  try {
    const mod = await import('better-sqlite3');
    const d = new mod.default(DB_PATH, { readonly: true, fileMustExist: true });
    d.pragma('query_only = ON');
    return { db: d, driver: 'better-sqlite3' };
  } catch (e) {
    log(`better-sqlite3 加载失败（通常为 Node ABI/路径问题），回退 node:sqlite: ${e.message}`);
  }
  // 2) node:sqlite 内置模块（Node >= 22.5）
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(DB_PATH, { readOnly: true });
  d.exec('PRAGMA query_only = ON');
  return { db: d, driver: 'node:sqlite' };
}

const MAX_ROWS = 50;
const serverInfo = { name: 'bk-spider', version: '1.0.0' };

/** 行数上限截断 */
function cap(rows, limit) {
  const n = Math.min(rows.length, limit, MAX_ROWS);
  return {
    rows: rows.slice(0, n),
    total: rows.length,
    truncated: rows.length > n,
  };
}

function text(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** 开关包装：MCP 已关闭时工具调用直接返回明确错误（保持连接，实时生效） */
function guarded(handler) {
  return async (args) => {
    if (!isMcpEnabled()) {
      log('工具调用被拒绝：MCP 已在系统设置中关闭');
      return text({
        error: 'MCP 数据开放已在「BK找房 → 系统设置 → MCP 数据开放」中关闭；如需使用请在设置中重新开启（实时生效）。',
      });
    }
    return handler(args);
  };
}

function toNum(v) {
  return v == null || v === '' ? null : Number(v);
}

// ─── 查询实现（与 Web 端 src/lib/ai/tools.ts 同口径） ────────────────────────

function qListDates(community, city) {
  const conds = [];
  const params = [];
  if (community) { conds.push('h.community = ?'); params.push(community); }
  if (city) { conds.push('h.city = ?'); params.push(city); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT h.community, h.city, date(h.created_at) AS crawl_date, COUNT(*) AS listings,
           MIN(h.total_price) AS min_total_price, MAX(h.total_price) AS max_total_price,
           AVG(h.unit_price) AS avg_unit_price
    FROM house_listings h
    ${where}
    GROUP BY h.community, h.city, date(h.created_at)
    ORDER BY crawl_date DESC
    LIMIT 200
  `).all(...params);
  return {
    dates: rows.map(r => ({
      community: r.community,
      city: r.city,
      date: r.crawl_date,
      listings: r.listings,
      min_total_price_wan: toNum(r.min_total_price),
      max_total_price_wan: toNum(r.max_total_price),
      avg_unit_price_yuan: r.avg_unit_price != null ? Math.round(Number(r.avg_unit_price) * 10000) : null,
    })),
    latest: rows[0]?.crawl_date ?? null,
    note: '最新采集日期在首行；单价已换算为 元/㎡',
  };
}

function qCommunityStats(keyword, city, limit) {
  const conds = [];
  const params = [];
  if (keyword) { conds.push('h.community LIKE ?'); params.push(`%${keyword}%`); }
  if (city) { conds.push('h.city = ?'); params.push(city); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db.prepare(`
    WITH per_url AS (
      SELECT h.detail_url, MAX(h.id) AS max_id
      FROM house_listings h ${where}
      GROUP BY h.detail_url
    ),
    latest AS (
      SELECT h.community, h.city, h.house_type, h.area, h.unit_price, h.total_price
      FROM house_listings h
      INNER JOIN per_url t ON t.max_id = h.id
      WHERE h.is_deleted = 0
    )
    SELECT community, city,
           COUNT(*) AS listings,
           ROUND(AVG(unit_price), 2) AS avg_unit_price,
           MIN(total_price) AS min_total_price,
           MAX(total_price) AS max_total_price,
           ROUND(AVG(area), 1) AS avg_area,
           COUNT(DISTINCT house_type) AS house_types
    FROM latest
    GROUP BY community, city
    ORDER BY listings DESC
    LIMIT ?
  `).all(...params, Math.min(limit ?? 20, MAX_ROWS));
  return {
    communities: rows.map(r => ({
      community: r.community,
      city: r.city,
      listings: r.listings,
      avg_unit_price_yuan: r.avg_unit_price != null ? Math.round(Number(r.avg_unit_price) * 10000) : null,
      min_total_price_wan: toNum(r.min_total_price),
      max_total_price_wan: toNum(r.max_total_price),
      avg_area_sqm: toNum(r.avg_area),
    })),
    truncated: rows.length >= Math.min(limit ?? 20, MAX_ROWS),
  };
}

function qListings(args) {
  const { community, city, date, house_type, area_min, area_max, price_min, price_max, order, limit } = args;
  const conds = ['h.is_deleted = 0'];
  const params = [];
  if (community) { conds.push('h.community = ?'); params.push(community); }
  if (city) { conds.push('h.city = ?'); params.push(city); }
  if (date) { conds.push('date(h.created_at) = ?'); params.push(date); }
  if (house_type) { conds.push('h.house_type LIKE ?'); params.push(`%${house_type}%`); }
  if (area_min != null) { conds.push('h.area >= ?'); params.push(area_min); }
  if (area_max != null) { conds.push('h.area <= ?'); params.push(area_max); }
  if (price_min != null) { conds.push('h.total_price >= ?'); params.push(price_min); }
  if (price_max != null) { conds.push('h.total_price <= ?'); params.push(price_max); }
  const orderBy = { unit_price: 'h.unit_price', total_price: 'h.total_price', area: 'h.area', created_at: 'h.created_at' }[order ?? 'created_at'] ?? 'h.created_at';
  const dir = order === 'unit_price' || order === 'total_price' || order === 'area' ? 'ASC' : 'DESC';

  const rows = db.prepare(`
    SELECT h.detail_url, h.title, h.house_type, h.area, h.unit_price, h.total_price,
           h.floor_info, h.orientation, h.tags, h.follow_count, h.build_year, h.community, h.city
    FROM house_listings h
    INNER JOIN (
      SELECT detail_url, MAX(id) AS max_id
      FROM house_listings h
      WHERE ${conds.join(' AND ')}
      GROUP BY detail_url
    ) t ON t.max_id = h.id
    ORDER BY ${orderBy} ${dir}
    LIMIT ?
  `).all(...params, Math.min(limit ?? 20, MAX_ROWS));
  const capped = cap(rows, limit ?? 20);
  return {
    ...capped,
    listings: capped.rows.map(r => ({
      detail_url: r.detail_url,
      community: r.community,
      city: r.city,
      title: typeof r.title === 'string' ? r.title.slice(0, 60) : '',
      house_type: r.house_type,
      area_sqm: toNum(r.area),
      unit_price_yuan: r.unit_price != null ? Math.round(Number(r.unit_price) * 10000) : null,
      total_price_wan: toNum(r.total_price),
      floor_info: r.floor_info,
      orientation: r.orientation,
      follow_count: r.follow_count,
      build_year: r.build_year,
    })),
    note: 'unit_price_yuan 单位为 元/㎡；total_price_wan 单位为 万',
  };
}

function qPriceHistory(args) {
  const { detail_url, community, city, limit } = args;
  let rows;
  if (detail_url) {
    rows = db.prepare(`
      SELECT date(created_at) AS d, unit_price, total_price, area
      FROM house_listings WHERE detail_url = ? AND is_deleted = 0
      GROUP BY d ORDER BY d DESC LIMIT ?
    `).all(detail_url, Math.min(limit ?? 60, 200));
    return { detail_url, points: rows.map(r => ({ date: r.d, unit_price_yuan: toNum(r.unit_price) != null ? Math.round(Number(r.unit_price) * 10000) : null, total_price_wan: toNum(r.total_price), area_sqm: toNum(r.area) })) };
  }
  if (community) {
    const conds = ['is_deleted = 0', 'community = ?'];
    const params = [community];
    if (city) { conds.push('city = ?'); params.push(city); }
    rows = db.prepare(`
      SELECT date(created_at) AS d,
             COUNT(DISTINCT detail_url) AS listings,
             ROUND(AVG(unit_price), 2) AS avg_unit_price,
             MIN(total_price) AS min_total_price,
             MAX(total_price) AS max_total_price
      FROM house_listings
      WHERE ${conds.join(' AND ')}
      GROUP BY d ORDER BY d DESC LIMIT ?
    `).all(...params, Math.min(limit ?? 60, 200));
    return {
      community,
      points: rows.map(r => ({
        date: r.d,
        listings: r.listings,
        avg_unit_price_yuan: r.avg_unit_price != null ? Math.round(Number(r.avg_unit_price) * 10000) : null,
        min_total_price_wan: toNum(r.min_total_price),
        max_total_price_wan: toNum(r.max_total_price),
      })),
    };
  }
  return { error: '需要提供 detail_url 或 community 之一' };
}

function qExpired(args) {
  const { community, city, date, limit } = args;
  const per = db.prepare(`
    SELECT community, MAX(date(created_at)) AS latest_date
    FROM house_listings h
    WHERE is_deleted = 0 AND community = ?
    GROUP BY community
  `).get(community);
  if (!per?.latest_date) return { error: `未找到该小区的在架记录: ${community}` };
  const baseDate = date || per.latest_date;

  const conds = ['h.community = ?', 'h.is_deleted = 1', 'date(h.created_at) <= ?'];
  const params = [community, baseDate];
  if (city) { conds.push('h.city = ?'); params.push(city); }
  const rows = db.prepare(`
    SELECT h.detail_url, h.title, h.house_type, h.area, h.unit_price, h.total_price, h.created_at
    FROM house_listings h
    INNER JOIN (
      SELECT detail_url, MAX(id) AS max_id
      FROM house_listings h
      WHERE ${conds.join(' AND ')}
      GROUP BY detail_url
    ) t ON t.max_id = h.id
    WHERE date(h.created_at) <= ?
      AND NOT EXISTS (
        SELECT 1 FROM house_listings h2
        WHERE h2.detail_url = h.detail_url AND h2.is_deleted = 0 AND date(h2.created_at) <= ?
      )
    ORDER BY h.created_at DESC
    LIMIT ?
  `).all(...params, baseDate, Math.min(limit ?? 20, MAX_ROWS));
  const capped = cap(rows, limit ?? 20);
  return {
    community,
    base_date: baseDate,
    ...capped,
    expired: capped.rows.map(r => ({
      detail_url: r.detail_url,
      title: typeof r.title === 'string' ? r.title.slice(0, 60) : '',
      house_type: r.house_type,
      area_sqm: toNum(r.area),
      unit_price_yuan: r.unit_price != null ? Math.round(Number(r.unit_price) * 10000) : null,
      total_price_wan: toNum(r.total_price),
      last_seen: r.created_at?.slice(0, 10),
    })),
    note: '失效=基准日期前曾上架但基准日期已不在架（卖出或下架）',
  };
}

function qNotes(community) {
  const conds = [];
  const params = [];
  if (community) {
    conds.push(`EXISTS (SELECT 1 FROM house_listings h WHERE h.detail_url = n.detail_url AND h.community = ?)`);
    params.push(community);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT n.detail_url, n.note, n.created_at, n.updated_at,
           (SELECT h.community FROM house_listings h WHERE h.detail_url = n.detail_url LIMIT 1) AS community
    FROM house_note n
    ${where}
    ORDER BY n.updated_at DESC
    LIMIT ?
  `).all(...params, MAX_ROWS);
  return {
    notes: rows.map(r => ({
      community: r.community,
      detail_url: r.detail_url,
      note: r.note,
      updated_at: r.updated_at,
    })),
    count: rows.length,
    note: '手记为用户实地了解的真实底价/成交价，可信度高于挂牌价',
  };
}

function qCommunityInfo(name) {
  try {
    const rows = name
      ? db.prepare(`SELECT * FROM community_info WHERE community LIKE ? LIMIT ?`).all(`%${name}%`, 10)
      : db.prepare(`SELECT * FROM community_info LIMIT ?`).all(20);
    return { communities: rows, count: rows.length };
  } catch {
    return { communities: [], count: 0, note: 'community_info 表暂无数据' };
  }
}

// ─── MCP 服务器与工具注册 ────────────────────────────────────────────────────

const server = new McpServer(serverInfo);

const communitySchema = { community: z.string().optional().describe('小区名称（精确匹配）') };
const citySchema = { city: z.string().optional().describe('城市名称，如 济南') };

server.tool(
  'bk_list_dates',
  '查询小区可用的数据采集日期列表（分析基准日期用返回的 latest）',
  { ...communitySchema, ...citySchema },
  guarded(async ({ community, city }) => text(qListDates(community, city)))
);

server.tool(
  'bk_community_stats',
  '按关键词模糊搜索小区并返回行情统计（挂牌数、均价等），不指定关键词返回挂牌量最多的小区',
  {
    keyword: z.string().optional().describe('小区名关键词（模糊匹配），留空返回挂牌量最多的前 N 个'),
    ...citySchema,
    limit: z.number().int().min(1).max(MAX_ROWS).optional().describe('返回条数上限，默认 20'),
  },
  guarded(async ({ keyword, city, limit }) => text(qCommunityStats(keyword, city, limit)))
);

server.tool(
  'bk_listings',
  '查询小区某采集日的在架房源明细（可按户型/面积/总价筛选排序），含 detail_url 与房源标题',
  {
    community: z.string().optional().describe('小区名称（精确匹配）'),
    ...citySchema,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('采集日期 YYYY-MM-DD（默认最新）'),
    house_type: z.string().optional().describe('户型关键词，如 三居'),
    area_min: z.number().optional().describe('最小面积（㎡）'),
    area_max: z.number().optional().describe('最大面积（㎡）'),
    price_min: z.number().optional().describe('最低总价（万）'),
    price_max: z.number().optional().describe('最高总价（万）'),
    order: z.enum(['unit_price', 'total_price', 'area', 'created_at']).optional().describe('排序字段（默认最新采集）'),
    limit: z.number().int().min(1).max(MAX_ROWS).optional().describe('返回条数上限，默认 20'),
  },
  guarded(async (args) => text(qListings(args)))
);

server.tool(
  'bk_price_history',
  '查询价格历史：按 detail_url 查单套房源走势，或按 community 查小区整体走势（挂牌数/均价）',
  {
    detail_url: z.string().optional().describe('房源详情页 URL（查单套走势）'),
    community: z.string().optional().describe('小区名称（查小区整体走势）'),
    ...citySchema,
    limit: z.number().int().min(1).max(200).optional().describe('返回数据点上限，默认 60'),
  },
  guarded(async (args) => text(qPriceHistory(args)))
);

server.tool(
  'bk_expired_listings',
  '查询小区失效房源（曾上架但基准日期已不在架，即卖出或下架），用于去化分析',
  {
    community: z.string().describe('小区名称（精确匹配）'),
    ...citySchema,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('基准日期 YYYY-MM-DD（默认该小区最新采集日）'),
    limit: z.number().int().min(1).max(MAX_ROWS).optional().describe('返回条数上限，默认 20'),
  },
  guarded(async (args) => text(qExpired(args)))
);

server.tool(
  'bk_notes',
  '查询用户手记（实地了解的真实底价/成交价，可信度高于挂牌价）',
  { community: z.string().optional().describe('按小区过滤（留空返回全部）') },
  guarded(async ({ community }) => text(qNotes(community)))
);

server.tool(
  'bk_community_info',
  '查询小区背景信息（所属板块、地址、建成年份、开发商、物业等，为用户手工维护）',
  { name: z.string().optional().describe('小区名关键词（留空返回全部）') },
  guarded(async ({ name }) => text(qCommunityInfo(name)))
);

// ─── 启动 ────────────────────────────────────────────────────────────────────

async function main() {
  const opened = await openDatabase();
  db = opened.db;
  driver = opened.driver;
  log(`数据库已打开（${driver}）| MCP 开关: ${isMcpEnabled() ? '开启' : '关闭'} | ${DB_PATH}`);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`MCP 服务器已就绪（stdio）: ${serverInfo.name}@${serverInfo.version}`);
}

main().catch((e) => {
  log(`启动失败: ${e.stack ?? e.message ?? e}`);
  process.exit(1);
});
