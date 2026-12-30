/**
 * AI 分析 Agent 工具层（只读）
 *
 * 把本地采集数据封装为 LLM 可调用的只读工具（OpenAI function calling 风格）。
 * 约定：
 *   - 不开放裸 SQL，全部参数走白名单校验 + 预编译参数化，防注入；
 *   - 每个工具限制返回行数，超出时返回 truncated: true，提示模型缩小筛选；
 *   - 返回数据中显式标注单位：unit_price 均已换算为「元/平方米」，total_price 单位「万」；
 *   - 手记/标签等自由文本仅为数据参考，防提示注入的声明放在系统提示词中。
 */

import { getDb, initDatabase } from '@/lib/db/database';
import { getDBPath } from '@/lib/settings';
import type { ToolSchema } from './client';

// ─── 参数校验辅助 ─────────────────────────────────────────────────────────────

function strArg(args: Record<string, unknown>, key: string, maxLen = 100): string | undefined {
  const v = args[key];
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, maxLen) : undefined;
}

function numArg(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = args[key];
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, n));
}

function cap<T>(rows: T[], limit: number, keyCount: (rows: T[]) => number): { rows: T[]; truncated: boolean; total: number } {
  const total = keyCount(rows);
  return { rows: rows.slice(0, limit), truncated: total > limit, total };
}

// ─── 工具 Schema（提供给 LLM） ───────────────────────────────────────────────

export const AI_TOOLS: ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'get_listing_dates',
      description: '查询小区可用的房源采集日期列表（返回最新采集日 latest 可作为其他工具的 crawlDate/baseDate 默认值）',
      parameters: {
        type: 'object',
        properties: {
          community: { type: 'string', description: '小区名称（精确匹配）' },
        },
        required: ['community'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_community_stats',
      description: '按小区聚合的统计概览：最新采集日、在架挂牌数、单价均价/中位数/区间（元/平）、总价均价（万）。用于多小区横向对比或了解某小区整体行情',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '小区名称关键词（模糊匹配，可多个小区）' },
          city: { type: 'string', description: '城市过滤（模糊匹配）' },
          limit: { type: 'number', description: '返回小区数上限，默认 20，最大 50' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_listings',
      description: '查询小区某采集日的在架房源明细（可按户型/面积/总价/楼层筛选），部分行含 image 字段（已包装好的站内图片代理 URL，可直接用于 Markdown 图片语法）。单价单位为元/平，总价单位为万',
      parameters: {
        type: 'object',
        properties: {
          community: { type: 'string', description: '小区名称（精确匹配）' },
          crawlDate: { type: 'string', description: '采集日期 YYYY-MM-DD，默认该小区最新采集日' },
          houseType: { type: 'string', description: '户型关键词，如 3室' },
          areaMin: { type: 'number', description: '最小面积（㎡）' },
          areaMax: { type: 'number', description: '最大面积（㎡）' },
          totalPriceMin: { type: 'number', description: '最小总价（万）' },
          totalPriceMax: { type: 'number', description: '最大总价（万）' },
          floorTypes: { type: 'string', description: '楼层类型，逗号分隔，如 低楼层,中楼层' },
          orderBy: { type: 'string', description: '排序字段：unit_price/total_price/area/follow_count，默认 unit_price' },
          order: { type: 'string', description: '排序方向 asc/desc，默认 asc' },
          limit: { type: 'number', description: '返回条数上限，默认 30，最大 50' },
        },
        required: ['community'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_price_history',
      description: '查询价格历史。传 detailUrl 查单套房源逐日价格；传 community 查小区逐日均价走势。单价单位元/平',
      parameters: {
        type: 'object',
        properties: {
          detailUrl: { type: 'string', description: '房源详情页链接（查单套历史时提供）' },
          community: { type: 'string', description: '小区名称（查小区均价走势时提供）' },
          limit: { type: 'number', description: '最多返回的日期点数，默认 60，最大 365' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_expired_listings',
      description: '查询小区失效房源（历史上架过但基准日已不在架，即卖出或下架），含去化周期与失效时间分布',
      parameters: {
        type: 'object',
        properties: {
          community: { type: 'string', description: '小区名称（精确匹配）' },
          baseDate: { type: 'string', description: '基准日期 YYYY-MM-DD，默认最新采集日' },
          limit: { type: 'number', description: '样本明细返回条数上限，默认 15，最大 50' },
        },
        required: ['community'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_notes',
      description: '查询小区房源的用户手记（实地了解的真实底价/成交价，可信度高于挂牌价，是议价分析的关键锚点）',
      parameters: {
        type: 'object',
        properties: {
          community: { type: 'string', description: '小区名称（精确匹配）' },
          limit: { type: 'number', description: '返回条数上限，默认 20，最大 30' },
        },
        required: ['community'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_community_info',
      description: '查询小区背景信息（所属板块、地址、建成年份、开发商、物业等，为用户手工维护）',
      parameters: {
        type: 'object',
        properties: {
          community: { type: 'string', description: '小区名称（精确匹配，留空返回全部）' },
        },
      },
    },
  },
];

export type ToolName =
  | 'get_listing_dates'
  | 'get_community_stats'
  | 'get_listings'
  | 'get_price_history'
  | 'get_expired_listings'
  | 'get_notes'
  | 'get_community_info';

const UNIT_META = {
  unit_price: '元/平方米（已从库内 万/平 换算）',
  total_price: '万元',
  area: '平方米',
};

// ─── 工具实现 ────────────────────────────────────────────────────────────────

async function getLatestDate(community: string, city?: string): Promise<string | null> {
  const db = getDb(getDBPath());
  const row = db.prepare(`
    SELECT date(MAX(created_at)) AS latest_date
    FROM house_listings
    WHERE is_deleted = 0 AND community = ? ${city ? `AND city LIKE '%' || ? || '%'` : ''}
  `).get(...(city ? [community, city] : [community])) as { latest_date: string | null };
  return row?.latest_date ?? null;
}

async function toolGetListingDates(args: Record<string, unknown>) {
  const community = strArg(args, 'community');
  if (!community) throw new Error('缺少 community 参数');
  const db = getDb(getDBPath());
  const rows = db.prepare(`
    SELECT DISTINCT date(created_at) AS d
    FROM house_listings
    WHERE is_deleted = 0 AND community = ?
    ORDER BY d DESC
    LIMIT 365
  `).all(community) as { d: string }[];
  return {
    community,
    latest: rows[0]?.d ?? null,
    dates: rows.map(r => r.d),
    count: rows.length,
  };
}

async function toolGetCommunityStats(args: Record<string, unknown>) {
  const keyword = strArg(args, 'keyword');
  const city = strArg(args, 'city');
  const limit = numArg(args, 'limit', 1, 50) ?? 20;
  const db = getDb(getDBPath());

  const conds: string[] = ['h.is_deleted = 0', `h.community != ''`];
  const params: unknown[] = [];
  if (keyword) { conds.push(`h.community LIKE '%' || ? || '%'`); params.push(keyword); }
  if (city) { conds.push(`h.city LIKE '%' || ? || '%'`); params.push(city); }
  const where = conds.join(' AND ');

  const sql = `
    WITH pairs AS (
      SELECT community, MAX(date(created_at)) AS latest_date
      FROM house_listings h
      WHERE ${where}
      GROUP BY community
    ),
    per AS (
      SELECT h.community, h.detail_url, h.unit_price, h.total_price, p.latest_date, MAX(h.city) AS city
      FROM house_listings h
      JOIN pairs p ON h.community = p.community AND date(h.created_at) = p.latest_date
      WHERE h.is_deleted = 0 AND h.detail_url IS NOT NULL
      GROUP BY h.community, h.detail_url
      HAVING MAX(h.id)
    ),
    ranked AS (
      SELECT community, unit_price,
             ROW_NUMBER() OVER (PARTITION BY community ORDER BY unit_price) AS rn,
             COUNT(*) OVER (PARTITION BY community) AS cnt
      FROM per WHERE unit_price > 0
    ),
    medians AS (
      SELECT community, ROUND(AVG(unit_price) * 10000) AS median_unit_price_yuan
      FROM ranked
      WHERE rn IN (CAST((cnt + 1) / 2 AS INTEGER), CAST((cnt + 2) / 2 AS INTEGER))
      GROUP BY community
    )
    SELECT
      per.community,
      MAX(per.city) AS city,
      pairs.latest_date AS base_date,
      COUNT(DISTINCT per.detail_url) AS listing_count,
      ROUND(AVG(per.unit_price) * 10000) AS avg_unit_price_yuan,
      ROUND(MIN(per.unit_price) * 10000) AS min_unit_price_yuan,
      ROUND(MAX(per.unit_price) * 10000) AS max_unit_price_yuan,
      ROUND(AVG(per.total_price), 1) AS avg_total_price_wan,
      m.median_unit_price_yuan
    FROM per
    JOIN pairs ON pairs.community = per.community AND pairs.latest_date = per.latest_date
    LEFT JOIN medians m ON m.community = per.community
    GROUP BY per.community
    ORDER BY listing_count DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params, limit) as Record<string, unknown>[];
  return {
    unit_meta: UNIT_META,
    communities: rows,
    count: rows.length,
  };
}

async function toolGetListings(args: Record<string, unknown>) {
  const community = strArg(args, 'community');
  if (!community) throw new Error('缺少 community 参数');
  const city = strArg(args, 'city');
  const houseType = strArg(args, 'houseType');
  const crawlDate = strArg(args, 'crawlDate', 10);
  const floorTypes = strArg(args, 'floorTypes', 100);
  const limit = numArg(args, 'limit', 1, 50) ?? 30;
  const areaMin = numArg(args, 'areaMin', 0, 100000);
  const areaMax = numArg(args, 'areaMax', 0, 100000);
  const totalPriceMin = numArg(args, 'totalPriceMin', 0, 100000);
  const totalPriceMax = numArg(args, 'totalPriceMax', 0, 100000);
  const orderByRaw = strArg(args, 'orderBy', 20) ?? 'unit_price';
  const orderBy = ['unit_price', 'total_price', 'area', 'follow_count', 'created_at'].includes(orderByRaw)
    ? orderByRaw : 'unit_price';
  const order = strArg(args, 'order', 4) === 'desc' ? 'DESC' : 'ASC';

  const baseDate = crawlDate ?? await getLatestDate(community, city);
  if (!baseDate) return { community, error: '该小区暂无采集数据' };

  const db = getDb(getDBPath());
  const conds: string[] = [
    'h.is_deleted = 0',
    'h.community = ?',
    "date(h.created_at) = ?",
    'h.detail_url IS NOT NULL',
  ];
  const params: unknown[] = [community, baseDate];
  if (city) { conds.push(`h.city LIKE '%' || ? || '%'`); params.push(city); }
  if (houseType) { conds.push(`h.house_type LIKE '%' || ? || '%'`); params.push(houseType); }
  if (areaMin !== undefined) { conds.push('h.area >= ?'); params.push(areaMin); }
  if (areaMax !== undefined) { conds.push('h.area <= ?'); params.push(areaMax); }
  if (totalPriceMin !== undefined) { conds.push('h.total_price >= ?'); params.push(totalPriceMin); }
  if (totalPriceMax !== undefined) { conds.push('h.total_price <= ?'); params.push(totalPriceMax); }
  if (floorTypes) {
    const parts = floorTypes.split(',').map(s => s.trim()).filter(Boolean).slice(0, 5);
    if (parts.length) {
      conds.push(`(${parts.map(() => `h.floor_info LIKE '%' || ? || '%'`).join(' OR ')})`);
      params.push(...parts);
    }
  }

  // 每个 detail_url 取当天最新一条（id 最大）
  // 注意：conds 中的条件使用 h. 前缀，子查询必须带 h 别名
  const rows = db.prepare(`
    SELECT h.detail_url, h.title, h.house_type, h.area, h.unit_price, h.total_price,
           h.floor_info, h.orientation, h.tags, h.follow_count, h.build_year, h.header_image
    FROM house_listings h
    INNER JOIN (
      SELECT detail_url, MAX(id) AS max_id
      FROM house_listings h
      WHERE ${conds.join(' AND ')}
      GROUP BY detail_url
    ) t ON t.max_id = h.id
    ORDER BY ${orderBy === 'created_at' ? 'h.created_at' : `h.${orderBy}`} ${order}
  `).all(...params) as Record<string, unknown>[];

  const { rows: capped, truncated, total } = cap(rows, limit, r => r.length);
  return {
    community,
    base_date: baseDate,
    unit_meta: UNIT_META,
    total_matched: total,
    truncated,
    listings: capped.map(r => ({
      detail_url: r.detail_url,
      title: typeof r.title === 'string' ? r.title.slice(0, 60) : '',
      house_type: r.house_type,
      area_sqm: r.area,
      unit_price_yuan: r.unit_price != null ? Math.round(Number(r.unit_price) * 10000) : null,
      total_price_wan: r.total_price,
      floor_info: r.floor_info,
      orientation: r.orientation,
      tags: r.tags,
      follow_count: r.follow_count,
      build_year: r.build_year,
      // 站内图片代理 URL（绕过贝壳 CDN 防盗链），模型可直接用于 Markdown 图片语法，原样使用勿改写。
      // 注意：贝壳 CDN 仅接受 header_image 原样的尺寸参数（实测 w_280,h_210 可用，
      // 改写为其他尺寸或去掉后缀均会被 CDN 拒绝 403/400），故严禁改写
      image: r.header_image ? `/api/proxy/image?url=${encodeURIComponent(String(r.header_image))}` : null,
    })),
  };
}

async function toolGetPriceHistory(args: Record<string, unknown>) {
  const detailUrl = strArg(args, 'detailUrl', 500);
  const community = strArg(args, 'community');
  const limit = numArg(args, 'limit', 1, 365) ?? 60;
  const db = getDb(getDBPath());

  if (detailUrl) {
    const rows = db.prepare(`
      SELECT date(created_at) AS d,
             ROUND(AVG(unit_price) * 10000) AS unit_price_yuan,
             ROUND(AVG(total_price), 1) AS total_price_wan
      FROM house_listings
      WHERE is_deleted = 0 AND detail_url = ?
      GROUP BY d
      ORDER BY d DESC
      LIMIT ?
    `).all(detailUrl, limit) as Record<string, unknown>[];
    return { detailUrl, unit_meta: UNIT_META, points: rows.reverse(), count: rows.length };
  }
  if (community) {
    const rows = db.prepare(`
      WITH per AS (
        SELECT date(created_at) AS d, detail_url, unit_price, total_price, MAX(id) AS max_id
        FROM house_listings
        WHERE is_deleted = 0 AND community = ? AND detail_url IS NOT NULL
        GROUP BY d, detail_url HAVING MAX(id)
      )
      SELECT d, ROUND(AVG(unit_price) * 10000) AS avg_unit_price_yuan,
             ROUND(AVG(total_price), 1) AS avg_total_price_wan,
             COUNT(*) AS listing_count
      FROM per
      GROUP BY d
      ORDER BY d DESC
      LIMIT ?
    `).all(community, limit) as Record<string, unknown>[];
    return { community, unit_meta: UNIT_META, points: rows.reverse(), count: rows.length };
  }
  throw new Error('需要提供 detailUrl（查单套历史）或 community（查小区均价走势）之一');
}

async function toolGetExpiredListings(args: Record<string, unknown>) {
  const community = strArg(args, 'community');
  if (!community) throw new Error('缺少 community 参数');
  const city = strArg(args, 'city');
  const baseDateArg = strArg(args, 'baseDate', 10);
  const limit = numArg(args, 'limit', 1, 50) ?? 15;

  const baseDate = baseDateArg ?? await getLatestDate(community, city);
  if (!baseDate) return { community, error: '该小区暂无采集数据' };

  const db = getDb(getDBPath());
  const cityCond = city ? `AND h.city LIKE '%' || ? || '%'` : '';
  const cityParams = city ? [city] : [];

  const rows = db.prepare(`
    WITH per_url AS (
      SELECT detail_url, MAX(id) AS last_id,
             MIN(date(created_at)) AS first_seen,
             MAX(date(created_at)) AS last_seen,
             COUNT(DISTINCT date(created_at)) AS appear_days
      FROM house_listings h
      WHERE h.is_deleted = 0 AND h.community = ? AND h.detail_url IS NOT NULL ${cityCond}
      GROUP BY detail_url
    )
    SELECT h.detail_url, h.title, h.house_type, h.area, h.unit_price, h.total_price,
           h.floor_info, h.follow_count,
           p.first_seen, p.last_seen, p.appear_days
    FROM per_url p
    JOIN house_listings h ON h.id = p.last_id
    WHERE p.last_seen < ?
  `).all(community, ...cityParams, baseDate) as Record<string, unknown>[];

  const total = rows.length;
  // 失效时间分布与挂牌周期
  const baseTs = new Date(baseDate + 'T00:00:00').getTime();
  const buckets = { days_0_7: 0, days_8_30: 0, days_31_90: 0, days_over_90: 0 };
  let appearSum = 0;
  for (const r of rows) {
    const days = Math.round((baseTs - new Date(String(r.last_seen) + 'T00:00:00').getTime()) / 86400000);
    if (days <= 7) buckets.days_0_7++;
    else if (days <= 30) buckets.days_8_30++;
    else if (days <= 90) buckets.days_31_90++;
    else buckets.days_over_90++;
    appearSum += Number(r.appear_days) || 0;
  }

  const { rows: capped, truncated } = cap(rows, limit, r => r.length);
  return {
    community,
    base_date: baseDate,
    unit_meta: UNIT_META,
    total_expired: total,
    expired_time_distribution: buckets,
    avg_appear_days: total ? Number((appearSum / total).toFixed(1)) : null,
    truncated,
    samples: capped.map(r => ({
      detail_url: r.detail_url,
      title: typeof r.title === 'string' ? r.title.slice(0, 60) : '',
      house_type: r.house_type,
      area_sqm: r.area,
      unit_price_yuan: r.unit_price != null ? Math.round(Number(r.unit_price) * 10000) : null,
      total_price_wan: r.total_price,
      floor_info: r.floor_info,
      first_seen: r.first_seen,
      last_seen: r.last_seen,
      appear_days: r.appear_days,
    })),
  };
}

async function toolGetNotes(args: Record<string, unknown>) {
  const community = strArg(args, 'community');
  if (!community) throw new Error('缺少 community 参数');
  const city = strArg(args, 'city');
  const limit = numArg(args, 'limit', 1, 30) ?? 20;
  const cityCond = city ? `AND h.city LIKE '%' || ? || '%'` : '';
  const cityParams = city ? [city] : [];

  const db = getDb(getDBPath());
  let rows: Record<string, unknown>[] = [];
  try {
    rows = db.prepare(`
      SELECT n.note, h.detail_url, h.total_price, h.house_type, h.area, h.updated_at AS note_updated_at
      FROM house_note n
      JOIN (
        SELECT detail_url, MAX(id) AS max_id
        FROM house_listings h
        WHERE h.is_deleted = 0 AND h.community = ? AND h.detail_url IS NOT NULL ${cityCond}
        GROUP BY detail_url
      ) t ON t.detail_url = n.detail_url
      JOIN house_listings h ON h.id = t.max_id
      WHERE n.note != ''
      ORDER BY n.updated_at DESC
      LIMIT ?
    `).all(community, ...cityParams, limit) as Record<string, unknown>[];
  } catch {
    return { community, notes: [], count: 0, note: 'house_note 表暂不可用' };
  }

  return {
    community,
    unit_meta: UNIT_META,
    count: rows.length,
    notes: rows.map(r => ({
      detail_url: r.detail_url,
      listing_total_price_wan: r.total_price,
      house_type: r.house_type,
      area_sqm: r.area,
      note_text: String(r.note ?? '').replace(/\s+/g, ' ').slice(0, 200),
      note_updated_at: r.note_updated_at,
    })),
  };
}

async function toolGetCommunityInfo(args: Record<string, unknown>) {
  const community = strArg(args, 'community');
  const db = getDb(getDBPath());
  let rows: Record<string, unknown>[] = [];
  try {
    rows = (community
      ? db.prepare(`SELECT * FROM community_info WHERE community = ?`).all(community)
      : db.prepare(`SELECT * FROM community_info LIMIT 50`).all()
    ) as Record<string, unknown>[];
  } catch {
    return { communities: [], note: 'community_info 表暂不可用' };
  }
  return { communities: rows, count: rows.length };
}

const TOOL_EXECUTORS: Record<ToolName, (args: Record<string, unknown>) => Promise<unknown>> = {
  get_listing_dates: toolGetListingDates,
  get_community_stats: toolGetCommunityStats,
  get_listings: toolGetListings,
  get_price_history: toolGetPriceHistory,
  get_expired_listings: toolGetExpiredListings,
  get_notes: toolGetNotes,
  get_community_info: toolGetCommunityInfo,
};

/** 工具结果字符串上限（防止 Observation 撑爆上下文） */
export const TOOL_OUTPUT_CHAR_LIMIT = 12000;

/**
 * 执行工具（含初始化与异常兜底）。
 * 工具失败不抛出，而是返回 { ok: false, error } 让模型自行调整参数重试。
 */
export async function executeTool(
  name: string,
  args: Record<string, unknown>
): Promise<{ ok: boolean; data: unknown; error?: string }> {
  const executor = TOOL_EXECUTORS[name as ToolName];
  if (!executor) {
    return { ok: false, data: null, error: `未知工具: ${name}` };
  }
  try {
    await initDatabase(getDBPath());
    const data = await executor(args);
    return { ok: true, data };
  } catch (e) {
    return { ok: false, data: null, error: String(e instanceof Error ? e.message : e) };
  }
}

/** 工具结果序列化（含长度截断保护） */
export function serializeToolResult(data: unknown): string {
  const json = JSON.stringify(data);
  if (json.length <= TOOL_OUTPUT_CHAR_LIMIT) return json;
  return json.slice(0, TOOL_OUTPUT_CHAR_LIMIT) + `...(结果过长已截断至 ${TOOL_OUTPUT_CHAR_LIMIT} 字符，请缩小查询范围)`;
}

/** 生成给前端展示的工具调用简短摘要 */
export function summarizeToolResult(name: string, data: unknown): string {
  const d = (data ?? {}) as Record<string, unknown>;
  switch (name) {
    case 'get_listing_dates':
      return `可用采集日 ${d.count ?? 0} 个，最新 ${d.latest ?? '无'}`;
    case 'get_community_stats':
      return `匹配小区 ${d.count ?? 0} 个`;
    case 'get_listings':
      return d.error
        ? String(d.error)
        : `匹配 ${d.total_matched ?? 0} 套${d.truncated ? '（已截断）' : ''}`;
    case 'get_price_history':
      return `价格点 ${d.count ?? 0} 个`;
    case 'get_expired_listings':
      return d.error ? String(d.error) : `失效 ${d.total_expired ?? 0} 套`;
    case 'get_notes':
      return `手记 ${d.count ?? 0} 条`;
    case 'get_community_info':
      return `信息 ${d.count ?? 0} 条`;
    default:
      return '';
  }
}
