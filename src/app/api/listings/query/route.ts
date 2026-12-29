/**
 * 房源列表查询 API
 * GET /api/listings/query?community=xxx&crawlDate=2026-03-24&houseType=3室&excludeBasement=true&excludeLowFloor=true&orderBy=unit_price&order=asc&limit=500
 * crawlDate 为精确日期，查询当天采集的数据（date(created_at) = crawlDate）
 */

import { NextRequest } from 'next/server';
import { getDb } from '@/lib/db/database';
import { getDBPath } from '@/lib/settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export interface ListingRow {
  id: number;
  title: string;
  header_image: string | null;
  province: string;
  city: string;
  district: string;
  community: string;
  floor_info: string | null;
  build_year: number | null;
  house_type: string | null;
  area: number | null;
  orientation: string | null;
  total_price: number | null;
  unit_price: number | null;
  tags: string | null;
  detail_url: string | null;
  follow_count: number;
  publish_time: string | null;
  crawl_time: string;
  /** 上一次采集日期（不含当天）的单价，用于趋势对比，可能为 null */
  prev_unit_price: number | null;
  /** 上一次采集日期（不含当天）的总价，用于趋势对比，可能为 null */
  prev_total_price: number | null;
  /** 上一次采集日期 */
  prev_crawl_date: string | null;
}

class InvalidQuery extends Error {}

function numericParam(params: URLSearchParams, key: string): number | undefined {
  const raw = params.get(key);
  if (raw === null) return undefined;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(Number(raw))) {
    throw new InvalidQuery(`${key} 必须为有限非负数字`);
  }
  return Number(raw);
}

function integerParam(params: URLSearchParams, key: string, fallback: number): number {
  const raw = params.get(key);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw new InvalidQuery(`${key} 必须为正整数`);
  }
  return Number(raw);
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const community      = searchParams.get('community')?.trim() ?? '';
    const city           = searchParams.get('city')?.trim() ?? '';         // 城市过滤
    const crawlDate      = searchParams.get('crawlDate')?.trim() ?? '';   // YYYY-MM-DD
    const houseType      = searchParams.get('houseType')?.trim() ?? '';
    const excludeBasement  = searchParams.get('excludeBasement') !== 'false';
    const excludeLowFloor  = searchParams.get('excludeLowFloor') !== 'false';
    const excludeTwoFloor  = searchParams.get('excludeTwoFloor') === 'true';
    const excludeOneFloor  = searchParams.get('excludeOneFloor') === 'true';
    // 楼层类型筛选：逗号分隔，如 "低楼层,中楼层"；空字符串=不过滤
    const floorTypes       = (searchParams.get('floorTypes') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const areaMin = numericParam(searchParams, 'areaMin');
    const areaMax = numericParam(searchParams, 'areaMax');
    const totalPriceMin = numericParam(searchParams, 'totalPriceMin');
    const totalPriceMax = numericParam(searchParams, 'totalPriceMax');
    const detailUrl = searchParams.get('detailUrl')?.trim() ?? '';
    const exactCommunity = searchParams.get('exactCommunity') === 'true';
    for (const key of ['excludeBasement', 'excludeLowFloor', 'excludeTwoFloor', 'excludeOneFloor', 'exactCommunity']) {
      if (searchParams.has(key) && !['true', 'false'].includes(searchParams.get(key)!)) {
        throw new InvalidQuery(`${key} 必须为 true 或 false`);
      }
    }
    if (searchParams.has('detailUrl') && (!detailUrl || detailUrl.length > 2048)) throw new InvalidQuery('detailUrl 长度无效');
    if (floorTypes.some(value => !['低楼层', '中楼层', '高楼层'].includes(value)) || new Set(floorTypes).size !== floorTypes.length) {
      throw new InvalidQuery('floorTypes 必须为不重复的低楼层、中楼层或高楼层');
    }
    if ((areaMin !== undefined && areaMax !== undefined && areaMin > areaMax)
      || (totalPriceMin !== undefined && totalPriceMax !== undefined && totalPriceMin > totalPriceMax)) {
      throw new InvalidQuery('最小值不能大于最大值');
    }
    if (crawlDate && (!/^\d{4}-\d{2}-\d{2}$/.test(crawlDate)
      || !Number.isFinite(Date.parse(`${crawlDate}T00:00:00Z`))
      || new Date(`${crawlDate}T00:00:00Z`).toISOString().slice(0, 10) !== crawlDate)) {
      throw new InvalidQuery('crawlDate 必须为有效的 YYYY-MM-DD 日期');
    }
    // 排序字段白名单，防注入
    const allowedOrder   = ['unit_price', 'total_price', 'area', 'created_at'];
    const rawOrderBy     = searchParams.get('orderBy')?.trim() ?? 'unit_price';
    if (!allowedOrder.includes(rawOrderBy)) throw new InvalidQuery('orderBy 不在允许的排序字段中');
    const orderBy = rawOrderBy;
    const rawOrder = searchParams.get('order') ?? 'asc';
    if (!['asc', 'desc'].includes(rawOrder)) throw new InvalidQuery('order 必须为 asc 或 desc');
    const order = rawOrder === 'desc' ? 'DESC' : 'ASC';
    const requestedLimit = integerParam(searchParams, 'limit', 500);
    const paginated = searchParams.has('page') || searchParams.has('pageSize');
    const page = integerParam(searchParams, 'page', 1);
    const requestedPageSize = integerParam(searchParams, 'pageSize', 50);
    const limit = Math.min(paginated ? requestedPageSize : requestedLimit, 1000);
    const offset = paginated ? (page - 1) * limit : 0;
    if (!Number.isSafeInteger(offset)) throw new InvalidQuery('分页偏移过大');

    if (!community && !detailUrl) {
      return Response.json(
        { success: false, error: '参数缺失：community 或 detailUrl 至少提供一项', data: [] },
        { status: 400 }
      );
    }

    const db = getDb(getDBPath());

    const conditions: string[] = ['is_deleted = 0', 'detail_url IS NOT NULL'];
    const params: unknown[] = [];

    if (community) {
      conditions.push(exactCommunity ? 'community = ?' : 'community LIKE ?');
      params.push(exactCommunity ? community : `%${community}%`);
    }
    if (detailUrl) {
      conditions.push('detail_url = ?');
      params.push(detailUrl);
    }

    if (city) {
      conditions.push('city LIKE ?');
      params.push(`%${city}%`);
    }

    if (crawlDate) {
      // SQLite: date(created_at) = 'YYYY-MM-DD'
      conditions.push("date(created_at) = ?");
      params.push(crawlDate);
    }

    if (houseType) {
      conditions.push('house_type LIKE ?');
      params.push(`%${houseType}%`);
    }

    if (excludeBasement) {
      conditions.push("floor_info NOT LIKE '%地下室%'");
    }

    if (excludeLowFloor) {
      conditions.push("floor_info NOT LIKE '%共3%层%'");
    }

    if (excludeTwoFloor) {
      conditions.push("floor_info NOT LIKE '%共2%层%'");
    }

    if (excludeOneFloor) {
      conditions.push("floor_info NOT LIKE '%共1%层%'");
    }

    // 楼层类型筛选：floor_info LIKE '%低楼层%' OR '%中楼层%' OR '%高楼层%'
    if (floorTypes.length > 0 && floorTypes.length < 3) {
      const clauses = floorTypes.map(() => "floor_info LIKE ?").join(' OR ');
      conditions.push(`(${clauses})`);
      for (const ft of floorTypes) params.push(`%${ft}%`);
    }

    if (areaMin !== undefined) {
      conditions.push('area >= ?');
      params.push(areaMin);
    }
    if (areaMax !== undefined) {
      conditions.push('area <= ?');
      params.push(areaMax);
    }

    if (totalPriceMin !== undefined) {
      conditions.push('total_price >= ?');
      params.push(totalPriceMin);
    }
    if (totalPriceMax !== undefined) {
      conditions.push('total_price <= ?');
      params.push(totalPriceMax);
    }

    const where = conditions.join(' AND ');
    // Break equal-timestamp ties by id so count and pagination contain one row per URL.
    const from = `
      FROM house_listings t
      INNER JOIN (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY detail_url ORDER BY created_at DESC, id DESC) AS row_rank
        FROM house_listings WHERE ${where}
      ) dedup ON t.id = dedup.id AND dedup.row_rank = 1
    `;
    const total = (db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...params) as { total: number }).total;

    // 按 detail_url 去重，保留 created_at 最新的那一行
    // 通过相关标量子查询获取上一次采集日期的价格，用于趋势展示
    //
    // 性能说明：prev_* 子查询的比较条件必须写成 h2.created_at < t.created_at（不能套 date() 函数），
    // 否则 SQLite 无法命中 idx_detail_url_created_at 索引，会退化为对全表做相关子查询扫描 + 排序，
    // 数据量大时（如本表几万~十几万行）会导致整个接口耗时从几十毫秒暴涨到数秒。
    const sql = `
      SELECT
        t.id,
        t.title,
        t.header_image,
        t.province,
        t.city,
        t.district,
        t.community,
        t.floor_info,
        t.build_year,
        t.house_type,
        t.area,
        t.orientation,
        t.total_price,
        t.unit_price,
        t.tags,
        t.detail_url,
        t.follow_count,
        strftime('%Y-%m-%d', t.publish_time)     AS publish_time,
        strftime('%Y-%m-%d %H:%M', t.created_at) AS crawl_time,
        (
          SELECT h2.unit_price
          FROM house_listings h2
          WHERE h2.detail_url = t.detail_url
            AND h2.is_deleted = 0
            AND h2.created_at < t.created_at
          ORDER BY h2.created_at DESC
          LIMIT 1
        ) AS prev_unit_price,
        (
          SELECT h3.total_price
          FROM house_listings h3
          WHERE h3.detail_url = t.detail_url
            AND h3.is_deleted = 0
            AND h3.created_at < t.created_at
          ORDER BY h3.created_at DESC
          LIMIT 1
        ) AS prev_total_price,
        (
          SELECT strftime('%Y-%m-%d', h4.created_at)
          FROM house_listings h4
          WHERE h4.detail_url = t.detail_url
            AND h4.is_deleted = 0
            AND h4.created_at < t.created_at
          ORDER BY h4.created_at DESC
          LIMIT 1
        ) AS prev_crawl_date
      ${from}
      ORDER BY t.${orderBy} ${order}, t.id DESC
      LIMIT ? OFFSET ?
    `;

    const rows = db.prepare(sql).all(...params, limit, offset) as ListingRow[];
    const hasMore = offset + rows.length < total;
    return Response.json({
      success: true, data: rows, total,
      ...(paginated ? { page, pageSize: limit } : {}),
      meta: {
        mode: paginated ? 'pagination' : 'limit',
        page: paginated ? page : 1,
        pageSize: limit,
        offset,
        returned: rows.length,
        totalPages: Math.ceil(total / limit),
        hasMore,
        truncated: hasMore || offset > 0,
        capped: paginated ? requestedPageSize > limit : requestedLimit > limit,
      },
    });
  } catch (e) {
    if (e instanceof InvalidQuery) return Response.json({ success: false, error: e.message, data: [] }, { status: 400 });
    return Response.json({ success: false, error: String(e), data: [] }, { status: 500 });
  }
}
