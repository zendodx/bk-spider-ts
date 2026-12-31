/**
 * 设置管理 API
 * GET /api/settings - 获取配置
 * POST /api/settings - 保存配置
 */

import { NextRequest } from 'next/server';
import fs from 'fs';
import path from 'path';
import os from 'os';

const SETTINGS_FILE = path.join(os.homedir(), 'bk_spider_data', 'settings.json');

interface AppSettings {
  host: string;
  sug: string;
  maxPage: number;
  pageWait: number;
  speedMode: string;
  minDelay: number;
  maxDelay: number;
  pageInterval: number;
  maxRetries: number;
  exportExcel: boolean;
  exportCsv: boolean;
  dataDir: string;
  dbPath: string;
  /** 城市名 -> HOST URL 映射，支持自定义 */
  cityHostMap: Record<string, string>;
  /** AI 验证码求解：通义千问 API Key（空则禁用 AI 求解） */
  qwenApiKey: string;
  /** AI 验证码求解：视觉模型名称 */
  qwenModel: string;
  /** AI 分析 Agent：文本模型名称（需支持 tool-calling） */
  qwenTextModel: string;
  /** AI 分析：独立文本提供商 API Key（留空回退视觉配置） */
  textApiKey: string;
  /** AI 分析：独立文本提供商接口地址（留空回退视觉配置） */
  textBaseUrl: string;
  /** AI 验证码求解：OpenAI 兼容接口地址 */
  qwenBaseUrl: string;
  /** AI 验证码求解：是否开启 AI 自动识别（默认关闭，开启后仍需配置 API Key） */
  aiCaptchaEnabled: boolean;
  /** AI 验证码求解：单次验证码最大尝试轮数 */
  aiMaxAttempts: number;
  /** AI 分析联网搜索：搜索源（none/tavily/bocha/duckduckgo） */
  searchProvider: string;
  /** AI 分析联网搜索：搜索源 API Key（tavily/bocha 需要） */
  searchApiKey: string;
  /** AI 分析地图工具：高德 Web 服务 Key（lbs.amap.com） */
  amapKey: string;
  /** MCP 服务器开关：是否允许外部 MCP 客户端只读访问本地数据 */
  mcpEnabled: boolean;
}

const DEFAULT_CITY_HOST_MAP: Record<string, string> = {
  '济南市': 'https://jn.ke.com',
  '北京市': 'https://bj.ke.com',
  '上海市': 'https://sh.ke.com',
  '广州市': 'https://gz.ke.com',
  '深圳市': 'https://sz.ke.com',
  '成都市': 'https://cd.ke.com',
  '杭州市': 'https://hz.ke.com',
  '南京市': 'https://nj.ke.com',
  '武汉市': 'https://wh.ke.com',
  '西安市': 'https://xa.ke.com',
};

const DEFAULT_SETTINGS: AppSettings = {
  host: 'https://jn.ke.com',
  sug: '济南尊',
  maxPage: 500,
  pageWait: 1.0,
  speedMode: 'fast',
  minDelay: 1.5,
  maxDelay: 3.5,
  pageInterval: 2.0,
  maxRetries: 3,
  exportExcel: true,
  exportCsv: false,
  dataDir: path.join(os.homedir(), 'bk_spider_data', '采集数据'),
  dbPath: path.join(os.homedir(), 'bk_spider_data', 'bk_spider.db'),
  cityHostMap: DEFAULT_CITY_HOST_MAP,
  qwenApiKey: '',
  qwenModel: 'qwen-vl-max-latest',
  qwenTextModel: 'qwen-max',
  qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  textApiKey: '',
  textBaseUrl: '',
  aiCaptchaEnabled: true,
  aiMaxAttempts: 20,
  searchProvider: 'none',
  searchApiKey: '',
  amapKey: '',
  mcpEnabled: true,
};

function publicSettings(settings: AppSettings) {
  // Only publish known configuration fields, never arbitrary persisted secrets.
  const data = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, settings[key as keyof AppSettings]]));
  return {
    ...data,
    qwenApiKey: '',
    qwenApiKeyConfigured: Boolean(settings.qwenApiKey?.trim()),
    textApiKey: '',
    textApiKeyConfigured: Boolean(settings.textApiKey?.trim()),
    searchApiKey: '',
    searchApiKeyConfigured: Boolean(settings.searchApiKey?.trim()),
    amapKey: '',
    amapKeyConfigured: Boolean(settings.amapKey?.trim()),
  };
}

export async function GET() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      return Response.json({ success: true, data: publicSettings(DEFAULT_SETTINGS) }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const content = fs.readFileSync(SETTINGS_FILE, 'utf-8');
    const saved = JSON.parse(content);
    // 保留历史默认值迁移。
    let migrated = false;
    if (saved.maxPage === 50) { saved.maxPage = 500; migrated = true; }
    if (saved.aiMaxAttempts === 10) { saved.aiMaxAttempts = 20; migrated = true; }
    if (migrated) {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(saved, null, 2), 'utf-8');
    }
    const data = { ...DEFAULT_SETTINGS, ...saved };
    return Response.json({ success: true, data: publicSettings(data) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return Response.json({ success: true, data: publicSettings(DEFAULT_SETTINGS) }, { headers: { 'Cache-Control': 'no-store' } });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { data } = body ?? {};
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || (data.qwenApiKey !== undefined && typeof data.qwenApiKey !== 'string')
      || (data.clearQwenApiKey !== undefined && typeof data.clearQwenApiKey !== 'boolean')
      || (body.clearQwenApiKey !== undefined && typeof body.clearQwenApiKey !== 'boolean')) {
      return Response.json({ success: false, error: '设置参数无效' }, { status: 400 });
    }

    const dir = path.dirname(SETTINGS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // 先读出已保存的值再合并，避免调用方未提交的字段（如采集页的 AI 配置）被默认值覆盖
    let existing: Record<string, unknown> = {};
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        existing = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
      }
    } catch {
      // 文件损坏则视为无历史值
    }

    const updates = Object.fromEntries(Object.entries(data).filter(([key]) => key in DEFAULT_SETTINGS));
    // A blank input is the masked/unchanged value; clearing requires an explicit flag.
    if (typeof updates.qwenApiKey !== 'string' || !updates.qwenApiKey.trim()) delete updates.qwenApiKey;
    if (data.clearQwenApiKey === true || body.clearQwenApiKey === true) updates.qwenApiKey = '';
    if (typeof updates.textApiKey !== 'string' || !updates.textApiKey.trim()) delete updates.textApiKey;
    if (data.clearTextApiKey === true) updates.textApiKey = '';
    if (typeof updates.searchApiKey !== 'string' || !updates.searchApiKey.trim()) delete updates.searchApiKey;
    if (data.clearSearchApiKey === true) updates.searchApiKey = '';
    if (typeof updates.amapKey !== 'string' || !updates.amapKey.trim()) delete updates.amapKey;
    if (data.clearAmapKey === true) updates.amapKey = '';
    const merged = { ...DEFAULT_SETTINGS, ...existing, ...updates };
    delete (merged as Record<string, unknown>).qwenApiKeyConfigured;
    delete (merged as Record<string, unknown>).clearQwenApiKey;
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf-8');

    return Response.json({ success: true, message: '设置已保存', data: publicSettings(merged) });
  } catch (e) {
    return Response.json({ success: false, error: '设置保存失败' }, { status: 500 });
  }
}
