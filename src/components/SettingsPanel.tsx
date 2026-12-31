'use client';

import { useState, useEffect } from 'react';
import { useCityContext } from '@/lib/CityContext';
import { QWEN_VL_MODEL_PRESETS, QWEN_TEXT_MODEL_PRESETS } from '@/lib/ai/presets';

interface Settings {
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
  cityHostMap: Record<string, string>;
  qwenApiKey: string;
  qwenApiKeyConfigured?: boolean;
  clearQwenApiKey?: boolean;
  qwenModel: string;
  qwenTextModel: string;
  qwenBaseUrl: string;
  textApiKey: string;
  textApiKeyConfigured?: boolean;
  clearTextApiKey?: boolean;
  textBaseUrl: string;
  searchProvider: string;
  searchApiKey: string;
  searchApiKeyConfigured?: boolean;
  clearSearchApiKey?: boolean;
  amapKey: string;
  amapKeyConfigured?: boolean;
  clearAmapKey?: boolean;
  mcpEnabled: boolean;
}

interface MappingEntry {
  name: string;
  id: string;
}

export default function SettingsPanel() {
  const { reloadCityMap } = useCityContext();
  const [settings, setSettings] = useState<Settings>({
    host: 'https://jn.ke.com',
    sug: '',
    maxPage: 50,
    pageWait: 1.0,
    speedMode: 'normal',
    minDelay: 1.5,
    maxDelay: 3.5,
    pageInterval: 2.0,
    maxRetries: 3,
    exportExcel: true,
    exportCsv: true,
    dataDir: '',
    dbPath: '',
    cityHostMap: {},
    qwenApiKey: '',
    qwenModel: 'qwen-vl-max-latest',
    qwenTextModel: 'qwen-max',
    qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    textApiKey: '',
    textBaseUrl: '',
    searchProvider: 'none',
    searchApiKey: '',
    amapKey: '',
    mcpEnabled: true,
  });
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [mappingEntries, setMappingEntries] = useState<MappingEntry[]>([]);
  const [newEntry, setNewEntry] = useState({ name: '', id: '' });
  const [saved, setSaved] = useState(false);
  const [dbStatus, setDbStatus] = useState<{ testing: boolean; result: string | null }>({
    testing: false,
    result: null,
  });
  const [qwenStatus, setQwenStatus] = useState<{ testing: boolean; ok: boolean | null; result: string | null }>({
    testing: false,
    ok: null,
    result: null,
  });
  const [textStatus, setTextStatus] = useState<{ testing: boolean; ok: boolean | null; result: string | null }>({
    testing: false,
    ok: null,
    result: null,
  });

  // 设置分组标签页
  const TABS = [
    { id: 'spider', label: '🕷️ 采集设置' },
    { id: 'ai', label: '🤖 AI 能力' },
    { id: 'open', label: '🔗 数据开放' },
    { id: 'data', label: '🗄️ 数据存储' },
  ] as const;
  const [activeTab, setActiveTab] = useState<(typeof TABS)[number]['id']>('spider');

  // 城市-HOST 映射编辑状态
  const [newCityName, setNewCityName] = useState('');
  const [newCityHost, setNewCityHost] = useState('');

  useEffect(() => {
    // 加载设置
    fetch('/api/settings').then(r => r.json()).then(res => {
      if (res.success) setSettings({ ...res.data, cityHostMap: res.data.cityHostMap ?? {} });
    });
    // 加载映射
    fetch('/api/mapping').then(r => r.json()).then(res => {
      if (res.success) {
        setMapping(res.data || {});
        const entries = Object.entries(res.data || {}).map(([name, id]) => ({ name, id: id as string }));
        setMappingEntries(entries.sort((a, b) => a.name.localeCompare(b.name)));
      }
    });
  }, []);

  const saveSettings = async () => {
    const response = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: settings }),
    });
    const result = await response.json();
    if (!response.ok || !result.success) return;
    if (result.data) setSettings({ ...result.data, clearQwenApiKey: false });
    // 设置保存后刷新全局城市列表
    await reloadCityMap();
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const addCityHost = () => {
    const name = newCityName.trim();
    const host = newCityHost.trim();
    if (!name || !host) return;
    setSettings(p => ({ ...p, cityHostMap: { ...p.cityHostMap, [name]: host } }));
    setNewCityName('');
    setNewCityHost('');
  };

  const removeCityHost = (cityName: string) => {
    setSettings(p => {
      const next = { ...p.cityHostMap };
      delete next[cityName];
      return { ...p, cityHostMap: next };
    });
  };

  const updateCityHost = (cityName: string, newHost: string) => {
    setSettings(p => ({ ...p, cityHostMap: { ...p.cityHostMap, [cityName]: newHost } }));
  };

  const testDbConnection = async () => {
    setDbStatus({ testing: true, result: null });
    try {
      const res = await fetch('/api/db/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dbPath: settings.dbPath || undefined,
        }),
      });
      const data = await res.json();
      setDbStatus({ testing: false, result: data.message });
    } catch (e) {
      setDbStatus({ testing: false, result: `连接失败: ${e}` });
    }
  };

  /** 测试 AI 模型连通性（使用当前表单中的值，无需先保存） */
  const testQwenConnection = async () => {
    setQwenStatus({ testing: true, ok: null, result: null });
    try {
      const res = await fetch('/api/settings/test-qwen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: settings.qwenApiKey || undefined,
          model: settings.qwenModel || undefined,
          baseUrl: settings.qwenBaseUrl || undefined,
        }),
      });
      const data = await res.json();
      setQwenStatus({ testing: false, ok: !!data.success, result: data.message });
    } catch (e) {
      setQwenStatus({ testing: false, ok: false, result: `请求失败: ${e}` });
    }
  };

  /** 测试文本模型连通性（独立提供商；API Key/地址留空时服务端自动回退视觉配置） */
  const testTextConnection = async () => {
    setTextStatus({ testing: true, ok: null, result: null });
    try {
      const res = await fetch('/api/settings/test-qwen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: settings.textApiKey || undefined,
          model: settings.qwenTextModel || undefined,
          baseUrl: settings.textBaseUrl || undefined,
        }),
      });
      const data = await res.json();
      setTextStatus({ testing: false, ok: !!data.success, result: data.message });
    } catch (e) {
      setTextStatus({ testing: false, ok: false, result: `请求失败: ${e}` });
    }
  };

  const saveMapping = async (entries: MappingEntry[]) => {
    const obj: Record<string, string> = {};
    entries.forEach(e => { if (e.name) obj[e.name] = e.id; });
    await fetch('/api/mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: obj }),
    });
    setMapping(obj);
  };

  const addMappingEntry = () => {
    if (!newEntry.name) return;
    const updated = [...mappingEntries, newEntry];
    setMappingEntries(updated);
    setNewEntry({ name: '', id: '' });
    saveMapping(updated);
  };

  const removeMappingEntry = (idx: number) => {
    const updated = mappingEntries.filter((_, i) => i !== idx);
    setMappingEntries(updated);
    saveMapping(updated);
  };

  const InputField = ({
    label,
    value,
    onChange,
    type = 'text',
    placeholder = '',
    className = '',
  }: {
    label: string;
    value: string | number;
    onChange: (v: string) => void;
    type?: string;
    placeholder?: string;
    className?: string;
  }) => (
    <div className={className}>
      <label className="block text-xs font-medium text-gray-600 mb-1">{label}</label>
      <input
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
      />
    </div>
  );

  return (
    <div className="h-full overflow-y-auto bg-gray-50 p-6">
      <div className="max-w-3xl mx-auto">
        {/* 顶部：标题 + 保存按钮（始终可见，保存作用于全部分组） */}
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-bold text-gray-800">⚙️ 系统设置</h2>
          <button
            onClick={saveSettings}
            className={`px-5 py-2 text-sm font-semibold rounded-md transition-colors ${
              saved
                ? 'bg-green-500 text-white'
                : 'bg-blue-500 text-white hover:bg-blue-600'
            }`}
          >
            {saved ? '✓ 已保存' : '💾 保存设置'}
          </button>
        </div>

        {/* 分组标签栏 */}
        <div className="flex gap-1 mb-4 bg-white rounded-xl p-1 shadow-sm border border-gray-100">
          {TABS.map(t => (
            <button
              key={t.id}
              onClick={() => setActiveTab(t.id)}
              className={`flex-1 px-3 py-2 text-sm rounded-lg transition-colors ${
                activeTab === t.id
                  ? 'bg-blue-500 text-white font-medium shadow-sm'
                  : 'text-gray-600 hover:bg-gray-100'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="space-y-5">

        {/* ── 数据存储：数据库配置 ── */}
        {activeTab === 'data' && (
        <>
        {/* 数据库配置 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-4">🗄️ 数据库配置（SQLite）</h3>
          <InputField
            label="数据库文件路径"
            value={settings.dbPath}
            onChange={v => setSettings(p => ({ ...p, dbPath: v }))}
            placeholder="默认: ~/bk_spider_data/bk_spider.db"
            className="mb-3"
          />
          <div className="flex items-center gap-3">
            <button
              onClick={testDbConnection}
              disabled={dbStatus.testing}
              className="px-4 py-2 text-sm bg-gray-700 text-white rounded-md hover:bg-gray-800 disabled:opacity-50 transition-colors"
            >
              {dbStatus.testing ? '测试中...' : '🔗 测试连接'}
            </button>
            {dbStatus.result && (
              <span className={`text-sm ${
                dbStatus.result.includes('成功') ? 'text-green-600' : 'text-red-600'
              }`}>
                {dbStatus.result}
              </span>
            )}
          </div>
        </section>
        </>
        )}

        {/* ── 采集设置：默认参数 + 城市 HOST + 小区 ID 映射 ── */}
        {activeTab === 'spider' && (
        <>

        {/* 默认参数设置 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-4">⚙️ 默认参数</h3>
          <div className="grid grid-cols-2 gap-3">
            <InputField
              label="默认 HOST" value={settings.host}
              onChange={v => setSettings(p => ({ ...p, host: v }))}
              placeholder="https://jn.ke.com"
              className="col-span-2"
            />
            <InputField
              label="默认 SUG（小区名）" value={settings.sug}
              onChange={v => setSettings(p => ({ ...p, sug: v }))}
            />
            <InputField
              label="数据保存目录" value={settings.dataDir}
              onChange={v => setSettings(p => ({ ...p, dataDir: v }))}
              placeholder="默认: ~/bk_spider_data/采集数据"
            />
          </div>
        </section>

        {/* 城市-HOST 映射管理 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-1">🏙️ 城市 - HOST 映射</h3>
          <p className="text-xs text-gray-400 mb-4">
            配置城市名称与贝壳找房域名的对应关系，顶部城市下拉框依据此列表生成。
            修改后点击"保存设置"生效。
          </p>

          {/* 新增一行 */}
          <div className="flex gap-2 mb-3">
            <input
              type="text"
              value={newCityName}
              onChange={e => setNewCityName(e.target.value)}
              placeholder="城市名称（如：天津市）"
              className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <input
              type="text"
              value={newCityHost}
              onChange={e => setNewCityHost(e.target.value)}
              placeholder="HOST URL（如：https://tj.ke.com）"
              className="flex-[2] px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              onKeyDown={e => { if (e.key === 'Enter') addCityHost(); }}
            />
            <button
              onClick={addCityHost}
              disabled={!newCityName.trim() || !newCityHost.trim()}
              className="px-4 py-2 text-sm bg-blue-500 text-white rounded-md hover:bg-blue-600 disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              + 添加
            </button>
          </div>

          {/* 映射列表 */}
          <div className="border border-gray-200 rounded-md overflow-hidden">
            <div className="grid grid-cols-[120px_1fr_auto] bg-gray-50 px-3 py-2 text-xs font-semibold text-gray-500">
              <span>城市名称</span>
              <span>HOST URL</span>
              <span>操作</span>
            </div>
            <div className="max-h-56 overflow-y-auto divide-y divide-gray-100">
              {Object.keys(settings.cityHostMap).length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-gray-400">暂无配置</div>
              ) : (
                Object.entries(settings.cityHostMap)
                  .sort(([a], [b]) => a.localeCompare(b, 'zh'))
                  .map(([cityName, hostUrl]) => (
                    <div key={cityName} className="grid grid-cols-[120px_1fr_auto] items-center px-3 py-1.5 hover:bg-gray-50 gap-2">
                      <span className="text-sm text-gray-700 font-medium">{cityName}</span>
                      <input
                        type="text"
                        value={hostUrl}
                        onChange={e => updateCityHost(cityName, e.target.value)}
                        className="text-xs font-mono text-gray-600 border border-transparent hover:border-gray-200 focus:border-blue-400 rounded px-1.5 py-1 focus:outline-none w-full"
                      />
                      <button
                        onClick={() => removeCityHost(cityName)}
                        className="text-red-400 hover:text-red-600 text-xs px-2"
                      >
                        删除
                      </button>
                    </div>
                  ))
              )}
            </div>
          </div>
          <p className="text-xs text-gray-400 mt-2">💡 提示：可直接编辑 HOST URL 输入框，修改完成后点击"保存设置"生效</p>
        </section>
        </>
        )}

        {/* ── AI 能力：验证码识别 + 联网搜索 + 地图工具 ── */}
        {activeTab === 'ai' && (
        <>

        {/* AI 验证码识别（视觉提供商） */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-1">👁️ AI 验证码识别（视觉提供商）</h3>
          <p className="text-xs text-gray-400 mb-4">
            配置视觉模型后，爬虫遇到极验验证码会先由 AI 自动尝试通过，失败则回退人工接管。
            API Key 请在阿里云百炼平台获取。密钥不会读回，留空保存会保留已有密钥；清空需显式勾选。
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-medium text-gray-600 mb-1">API Key（DashScope）</label>
              <input
                type="password"
                value={settings.qwenApiKey}
                onChange={e => setSettings(p => ({ ...p, qwenApiKey: e.target.value, clearQwenApiKey: false }))}
                placeholder={settings.qwenApiKeyConfigured ? '已配置密钥（留空保持不变）' : 'sk-...（尚未配置密钥）'}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={settings.clearQwenApiKey ?? false}
                  onChange={e => setSettings(p => ({ ...p, clearQwenApiKey: e.target.checked, qwenApiKey: '' }))}
                />
                保存时清空已存 API Key
              </label>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">视觉模型</label>
              <input
                type="text"
                list="qwen-vl-models"
                value={settings.qwenModel}
                onChange={e => setSettings(p => ({ ...p, qwenModel: e.target.value }))}
                placeholder="qwen-vl-max-latest"
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <datalist id="qwen-vl-models">
                {QWEN_VL_MODEL_PRESETS.map(m => <option key={m} value={m} />)}
              </datalist>
            </div>
            <InputField
              label="接口地址（OpenAI 兼容）" value={settings.qwenBaseUrl}
              onChange={v => setSettings(p => ({ ...p, qwenBaseUrl: v }))}
              placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
            />
          </div>
          <div className="flex items-center gap-3 mt-3">
            <button
              onClick={testQwenConnection}
              disabled={qwenStatus.testing}
              className="px-4 py-2 text-sm bg-gray-700 text-white rounded-md hover:bg-gray-800 disabled:opacity-50 transition-colors"
            >
              {qwenStatus.testing ? '测试中...' : '🔌 测试连通性'}
            </button>
            {qwenStatus.result && (
              <span className={`text-sm ${
                qwenStatus.ok ? 'text-green-600' : 'text-red-600'
              }`}>
                {qwenStatus.result}
              </span>
            )}
          </div>
          <p className="text-xs text-gray-400 mt-2">💡 仅用于验证码识别；模型可输入预设值或任意 DashScope 支持的模型名，保存后即生效无需重启</p>
        </section>

        {/* AI 文本分析（独立提供商，可与视觉使用不同服务商） */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-1">📝 AI 文本分析（独立提供商）</h3>
          <p className="text-xs text-gray-400 mb-4">
            「AI 分析」对话与一键购房报告使用的模型，需支持工具调用（tool-calling）。
            可使用与验证码识别不同的服务商：API Key 与接口地址留空时自动回退上方的视觉提供商配置。
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-medium text-gray-600 mb-1">文本 API Key（可不同服务商）</label>
              <input
                type="password"
                value={settings.textApiKey}
                onChange={e => setSettings(p => ({ ...p, textApiKey: e.target.value, clearTextApiKey: false }))}
                placeholder={settings.textApiKeyConfigured ? '已配置密钥（留空保持不变）' : '尚未配置（留空则使用上方视觉提供商的密钥）'}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={settings.clearTextApiKey ?? false}
                  onChange={e => setSettings(p => ({ ...p, clearTextApiKey: e.target.checked, textApiKey: '' }))}
                />
                保存时清空已存 API Key
              </label>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">分析文本模型</label>
              <input
                type="text"
                list="qwen-text-models"
                value={settings.qwenTextModel}
                onChange={e => setSettings(p => ({ ...p, qwenTextModel: e.target.value }))}
                placeholder="qwen-max"
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <datalist id="qwen-text-models">
                {QWEN_TEXT_MODEL_PRESETS.map(m => <option key={m} value={m} />)}
              </datalist>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">文本接口地址（留空回退视觉配置）</label>
              <input
                type="text"
                value={settings.textBaseUrl}
                onChange={e => setSettings(p => ({ ...p, textBaseUrl: e.target.value }))}
                placeholder={settings.qwenBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1'}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
          <div className="flex items-center gap-3 mt-3">
            <button
              onClick={testTextConnection}
              disabled={textStatus.testing}
              className="px-4 py-2 text-sm bg-gray-700 text-white rounded-md hover:bg-gray-800 disabled:opacity-50 transition-colors"
            >
              {textStatus.testing ? '测试中...' : '🔌 测试连通性'}
            </button>
            {textStatus.result && (
              <span className={`text-sm ${
                textStatus.ok ? 'text-green-600' : 'text-red-600'
              }`}>
                {textStatus.result}
              </span>
            )}
          </div>
        </section>

        {/* 联网搜索 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-1">🌐 联网搜索（AI 分析）</h3>
          <p className="text-xs text-gray-400 mb-4">
            为「AI 分析」提供联网检索能力：查询房贷政策、LPR 利率、楼市资讯等本地数据库之外的信息。
            默认禁用；搜索结果中的内容仅作参考，不会替代本地房源数据。
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">搜索源</label>
              <input
                type="text"
                list="search-providers"
                value={settings.searchProvider}
                onChange={e => setSettings(p => ({ ...p, searchProvider: e.target.value }))}
                placeholder="none"
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <datalist id="search-providers">
                <option value="none" />
                <option value="bocha" />
                <option value="bing_cn" />
                <option value="baidu" />
                <option value="tavily" />
                <option value="duckduckgo" />
              </datalist>
              <p className="text-xs text-gray-400 mt-1">国内推荐：bocha（需 Key）/ bing_cn、baidu（免 Key）；tavily（需 Key）；duckduckgo 部分网络不可用；none 禁用</p>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">搜索源 API Key</label>
              <input
                type="password"
                value={settings.searchApiKey}
                onChange={e => setSettings(p => ({ ...p, searchApiKey: e.target.value, clearSearchApiKey: false }))}
                placeholder={settings.searchApiKeyConfigured ? '已配置密钥（留空保持不变）' : '仅 bocha/tavily 需要（bing_cn/baidu 免 Key）'}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={settings.clearSearchApiKey ?? false}
                  onChange={e => setSettings(p => ({ ...p, clearSearchApiKey: e.target.checked, searchApiKey: '' }))}
                />
                保存时清空已存 Key
              </label>
            </div>
          </div>
        </section>

        {/* 地图工具 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-1">🗺️ 地图工具（高德，AI 分析）</h3>
          <p className="text-xs text-gray-400 mb-4">
            为「AI 分析」提供地图能力：小区定位、周边配套（地铁/学校/医院/商业）、通勤路线距离与耗时。
            需在高德开放平台（lbs.amap.com）免费注册并创建「Web 服务」类型 Key；未配置时地图工具不可用，AI 会自动说明。
          </p>
          <div className="grid grid-cols-1 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">高德 Web 服务 Key</label>
              <input
                type="password"
                value={settings.amapKey}
                onChange={e => setSettings(p => ({ ...p, amapKey: e.target.value, clearAmapKey: false }))}
                placeholder={settings.amapKeyConfigured ? '已配置 Key（留空保持不变）' : '尚未配置（32 位字符）'}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={settings.clearAmapKey ?? false}
                  onChange={e => setSettings(p => ({ ...p, clearAmapKey: e.target.checked, amapKey: '' }))}
                />
                保存时清空已存 Key
              </label>
            </div>
          </div>
        </section>
        </>
        )}

        {/* ── 数据开放：MCP ── */}
        {activeTab === 'open' && (
        <>

        {/* MCP 数据开放 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-sm font-bold text-gray-800 mb-1">🔗 MCP 数据开放</h3>
              <p className="text-xs text-gray-400 mb-2">
                开启后，外部 MCP 客户端（Claude Desktop / Cursor 等）可通过
                <code className="mx-1 px-1 py-0.5 rounded bg-gray-100 font-mono text-[11px]">mcp/server.mjs</code>
                只读访问本地采集数据（小区行情/房源/价格历史/手记等 7 个查询工具）。
              </p>
              <p className="text-xs text-gray-400">
                关闭后实时生效：客户端无需重启，工具调用会直接返回「已关闭」提示。接入配置示例见项目内
                <code className="mx-1 px-1 py-0.5 rounded bg-gray-100 font-mono text-[11px]">mcp/server.mjs</code>
                文件头注释。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSettings(p => ({ ...p, mcpEnabled: !p.mcpEnabled }))}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                settings.mcpEnabled ? 'bg-blue-500' : 'bg-gray-300'
              }`}
              title={settings.mcpEnabled ? '点击关闭 MCP 数据开放' : '点击开启 MCP 数据开放'}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                  settings.mcpEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
          <div className={`mt-3 px-3 py-2 rounded-lg text-xs ${settings.mcpEnabled ? 'bg-green-50 text-green-600' : 'bg-gray-100 text-gray-500'}`}>
            当前状态：{settings.mcpEnabled ? '✅ 已开启（外部客户端可只读访问本地数据）' : '⏸️ 已关闭（外部客户端无法访问）'}
          </div>
        </section>
        </>
        )}

        {/* ── 采集设置（续）：小区 ID 映射 ── */}
        {activeTab === 'spider' && (
        <>

        {/* 小区映射管理 */}
        <section className="bg-white rounded-xl p-5 shadow-sm border border-gray-100">
          <h3 className="text-sm font-bold text-gray-800 mb-4">🗺️ 小区 ID 映射管理</h3>
          <p className="text-xs text-gray-400 mb-3">维护小区名称与贝壳小区 ID 的对应关系，可精确爬取指定小区数据。</p>

          {/* 新增 */}
          <div className="flex gap-2 mb-3">
            <input
              type="text"
              value={newEntry.name}
              onChange={e => setNewEntry(p => ({ ...p, name: e.target.value }))}
              placeholder="小区名称"
              className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <input
              type="text"
              value={newEntry.id}
              onChange={e => setNewEntry(p => ({ ...p, id: e.target.value }))}
              placeholder="小区 ID"
              className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              onClick={addMappingEntry}
              className="px-4 py-2 text-sm bg-blue-500 text-white rounded-md hover:bg-blue-600 transition-colors"
            >
              + 添加
            </button>
          </div>

          {/* 列表 */}
          <div className="border border-gray-200 rounded-md overflow-hidden">
            <div className="grid grid-cols-[1fr_1fr_auto] bg-gray-50 px-3 py-2 text-xs font-semibold text-gray-500">
              <span>小区名称</span>
              <span>小区 ID</span>
              <span>操作</span>
            </div>
            <div className="max-h-48 overflow-y-auto divide-y divide-gray-100">
              {mappingEntries.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-gray-400">暂无数据</div>
              ) : (
                mappingEntries.map((entry, i) => (
                  <div key={i} className="grid grid-cols-[1fr_1fr_auto] px-3 py-2 text-sm hover:bg-gray-50">
                    <span className="text-gray-700 truncate">{entry.name}</span>
                    <span className="text-gray-500 font-mono text-xs truncate">{entry.id}</span>
                    <button
                      onClick={() => removeMappingEntry(i)}
                      className="text-red-400 hover:text-red-600 text-xs"
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
        </>
        )}

        </div>
      </div>
    </div>
  );
}
