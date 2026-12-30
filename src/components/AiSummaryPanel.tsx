'use client';

/**
 * 购房决策 AI 分析（ReAct 对话式）
 *
 * 用户以自然语言提问，Agent 在服务端自主调用只读数据工具取证
 * （库存/失效/手记/价格历史等），边查边答：
 *   - AI 回答使用 Markdown 渲染（标题/列表/表格/代码块/引用等）；
 *   - 工具调用卡片：执行中自动展开展示参数与状态，完成后自动折叠；
 *   - 思考型模型的思考过程流式展示，可折叠查看；
 * 支持多轮追问、一键购房报告、会话持久化与恢复。
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { useCityContext } from '@/lib/CityContext';

// ─── 类型 ────────────────────────────────────────────────────────────────────

type ToolStatus = 'running' | 'ok' | 'fail';

interface ToolStep {
  name: string;
  status: ToolStatus;
  summary: string;
  /** 查询参数（格式化 JSON 字符串，用于展开时展示） */
  args?: string;
}

interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
  /** 该消息关联的工具调用（assistant 消息才有） */
  tools?: ToolStep[];
  /** 思考型模型的思考过程（流式累积） */
  reasoning?: string;
  /** 是否流式生成中 */
  streaming?: boolean;
}

interface SessionRow {
  id: number;
  community: string;
  city: string;
  title: string;
  updated_at: string;
}

// ─── 轻量 Markdown 渲染（标题/列表/表格/代码块/引用/分隔线/行内代码/加粗） ────

/**
 * Markdown 图片（安全约束：仅允许站内图片代理路径，防止模型编造任意外链）
 */
function MarkdownImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (!src.startsWith('/api/proxy/image?url=')) {
    return <span className="text-gray-400 text-xs">[忽略非法图片链接：{alt || src.slice(0, 40)}]</span>;
  }
  if (failed) {
    return (
      <span className="block my-2 px-3 py-2 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-xs text-gray-400">
        🖼️ 房源图片加载失败（{alt || '图片'}）
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      className="block max-h-72 rounded-lg border border-gray-200 my-2 hover:shadow-md transition-shadow"
      onError={() => setFailed(true)}
    />
  );
}

/** 图片语法 token：![alt](url) */
const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/;

function renderInline(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|!\[[^\]]*\]\([^)\s]+\))/g);
  return parts.map((p, i) => {
    if (p.startsWith('**') && p.endsWith('**') && p.length > 4) {
      return <strong key={i} className="font-semibold text-gray-800">{p.slice(2, -2)}</strong>;
    }
    if (p.startsWith('`') && p.endsWith('`') && p.length > 2) {
      return <code key={i} className="px-1 py-0.5 rounded bg-gray-100 font-mono text-[12px] text-gray-700">{p.slice(1, -1)}</code>;
    }
    const img = p.match(MD_IMAGE_RE);
    if (img) {
      return <MarkdownImage key={i} src={img[2]} alt={img[1]} />;
    }
    return p;
  });
}

function splitTableRow(row: string): string[] {
  return row.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

function MarkdownView({ text }: { text: string }) {
  const lines = text.split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const t = lines[i].trim();

    // 代码块
    if (t.startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过闭合围栏
      blocks.push(
        <pre key={key++} className="my-2 px-3 py-2 rounded-lg bg-gray-900 text-gray-100 text-xs font-mono overflow-x-auto whitespace-pre">
          {buf.join('\n')}
        </pre>
      );
      continue;
    }

    // 表格：| a | b | 分隔行 | 数据行 |
    if (t.startsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
      const header = splitTableRow(t);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(splitTableRow(lines[i].trim()));
        i++;
      }
      blocks.push(
        <div key={key++} className="my-2 overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr>
                {header.map((c, j) => (
                  <th key={j} className="border border-gray-200 bg-gray-50 px-2 py-1 text-left font-semibold text-gray-700">
                    {renderInline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, j) => (
                <tr key={j} className="hover:bg-gray-50">
                  {r.map((c, k) => (
                    <td key={k} className="border border-gray-200 px-2 py-1 text-gray-600">
                      {renderInline(c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // 标题
    const h = t.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      blocks.push(
        <div key={key++} className={level <= 2 ? 'text-base font-bold text-gray-800 mt-4 mb-1' : 'text-sm font-bold text-gray-700 mt-3 mb-1'}>
          {renderInline(h[2])}
        </div>
      );
      i++;
      continue;
    }

    // 引用块
    if (t.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(
        <div key={key++} className="my-2 pl-3 border-l-2 border-gray-300 text-gray-500 space-y-0.5">
          {buf.map((l, j) => <div key={j}>{renderInline(l)}</div>)}
        </div>
      );
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,})$/.test(t)) {
      blocks.push(<hr key={key++} className="my-3 border-gray-200" />);
      i++;
      continue;
    }

    // 无序列表
    if (/^[-*]\s+/.test(t)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={key++} className="pl-5 list-disc space-y-0.5 my-1">
          {items.map((l, j) => <li key={j}>{renderInline(l)}</li>)}
        </ul>
      );
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(t)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim());
        i++;
      }
      blocks.push(
        <ol key={key++} className="pl-5 list-decimal space-y-0.5 my-1">
          {items.map((l, j) => <li key={j}>{renderInline(l)}</li>)}
        </ol>
      );
      continue;
    }

    // 空行
    if (t === '') {
      i++;
      continue;
    }

    // 独立成行的图片
    const imgOnly = t.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (imgOnly) {
      blocks.push(<MarkdownImage key={key++} src={imgOnly[2]} alt={imgOnly[1]} />);
      i++;
      continue;
    }

    // 普通段落
    blocks.push(<div key={key++}>{renderInline(t)}</div>);
    i++;
  }

  return <div className="text-sm leading-relaxed text-gray-600 space-y-1">{blocks}</div>;
}

// ─── 工具调用卡片（执行中展开，完成后折叠） ─────────────────────────────────

const TOOL_LABELS: Record<string, string> = {
  get_listing_dates: '采集日期',
  get_community_stats: '小区统计',
  get_listings: '在架房源',
  get_price_history: '价格历史',
  get_expired_listings: '失效房源',
  get_notes: '手记价格',
  get_community_info: '小区信息',
  web_search: '联网搜索',
  fetch_webpage: '网页抓取',
  map_geocode: '地图定位',
  map_poi_around: '周边配套',
  map_route: '路线规划',
};

function ToolCard({ tool }: { tool: ToolStep }) {
  const running = tool.status === 'running';
  const label = TOOL_LABELS[tool.name] ?? tool.name;
  return (
    <details
      open={running}
      className={`rounded-lg border text-xs transition-colors ${
        running
          ? 'border-blue-200 bg-blue-50/70'
          : tool.status === 'ok'
            ? 'border-gray-200 bg-white'
            : 'border-red-200 bg-red-50'
      }`}
    >
      <summary className="cursor-pointer select-none flex items-center gap-1.5 px-2.5 py-1.5 font-medium list-none [&::-webkit-details-marker]:hidden">
        <span className={running ? 'animate-pulse' : ''}>{running ? '⏳' : tool.status === 'ok' ? '🔍' : '❌'}</span>
        <span className={running ? 'text-blue-600' : tool.status === 'ok' ? 'text-gray-600' : 'text-red-500'}>{label}</span>
        <span className="text-gray-400 truncate max-w-[220px]" title={tool.summary}>
          {running ? '查询中...' : tool.summary}
        </span>
      </summary>
      <div className="px-3 py-2 border-t border-gray-200/70 space-y-1">
        {tool.args && (
          <div>
            <span className="text-gray-400">查询参数：</span>
            <pre className="mt-0.5 px-2 py-1 rounded bg-gray-50 border border-gray-100 font-mono text-[11px] text-gray-500 overflow-x-auto whitespace-pre-wrap">{tool.args}</pre>
          </div>
        )}
        {!running && (
          <div>
            <span className="text-gray-400">结果摘要：</span>
            <span className="text-gray-600">{tool.summary}</span>
          </div>
        )}
      </div>
    </details>
  );
}

// ─── 数据取证过程（外层容器：任一工具执行中展开，全部完成后折叠） ───────────

function ToolProcessView({ tools, streaming }: { tools: ToolStep[]; streaming: boolean }) {
  const doneCount = tools.filter(t => t.status !== 'running').length;
  const anyRunning = streaming && tools.some(t => t.status === 'running');
  return (
    <details
      open={anyRunning}
      className={`rounded-lg border text-xs ${anyRunning ? 'border-blue-200 bg-blue-50/40' : 'border-gray-200 bg-gray-50/60'}`}
    >
      <summary className="cursor-pointer select-none flex items-center gap-1.5 px-2.5 py-2 font-medium list-none [&::-webkit-details-marker]:hidden">
        <span className={anyRunning ? 'animate-pulse' : ''}>🛠️</span>
        <span className={anyRunning ? 'text-blue-600' : 'text-gray-600'}>数据取证过程</span>
        <span className="text-gray-400">
          {anyRunning ? `正在查询（已完成 ${doneCount} 次）` : `已完成 ${doneCount} 次查询`}
        </span>
        <span className="ml-auto text-gray-300 text-[10px]">点击展开/收起</span>
      </summary>
      <div className="px-2.5 pb-2 pt-1 space-y-1.5 border-t border-blue-100/70">
        {tools.map((t, j) => (
          <ToolCard key={`${t.name}-${j}`} tool={t} />
        ))}
      </div>
    </details>
  );
}

// ─── 思考过程（可折叠） ──────────────────────────────────────────────────────

function ReasoningView({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <details open={streaming} className="rounded-lg border border-purple-200 bg-purple-50/50 text-xs">
      <summary className="cursor-pointer select-none flex items-center gap-1.5 px-2.5 py-1.5 text-purple-500 font-medium list-none [&::-webkit-details-marker]:hidden">
        <span className={streaming ? 'animate-pulse' : ''}>💭</span>
        <span>思考过程</span>
        {streaming && <span className="text-purple-300">思考中...</span>}
        <span className="ml-auto text-purple-200 text-[10px]">点击展开/收起</span>
      </summary>
      <div className="px-3 py-2 border-t border-purple-100 text-gray-500 whitespace-pre-wrap leading-relaxed max-h-64 overflow-y-auto">
        {text}
        {streaming && <span className="inline-block w-1.5 h-3 ml-0.5 align-middle bg-purple-300 animate-pulse" />}
      </div>
    </details>
  );
}

// ─── 主面板 ──────────────────────────────────────────────────────────────────

/** 一键购房报告提示词（由 Agent 自主取证后撰写） */
function buildReportPrompt(community: string): string {
  return `请对小区「${community}」做一次完整的购房决策分析：先查询最新采集日期与在架库存概况，再查询失效房源的去化情况，并查询用户手记真实价格；基于以上数据输出 Markdown 报告，固定包含三章：\n## 一、库存房源分析\n## 二、失效房源分析\n## 三、综合购房建议\n第三章必须结合手记真实价格量化指出挂牌价与真实价的偏离幅度、议价空间、值得入手的户型/面积段与入手时机。`;
}

export default function AiSummaryPanel() {
  const { selectedCityFilter } = useCityContext();

  // 小区搜索 combobox
  const [community, setCommunity] = useState('');
  const [communityKeyword, setCommunityKeyword] = useState('');
  const [communityOptions, setCommunityOptions] = useState<string[]>([]);
  const [communityDropdownOpen, setCommunityDropdownOpen] = useState(false);
  const communityRef = useRef<HTMLDivElement>(null);

  // 会话
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sessionId, setSessionId] = useState<number | null>(null);

  // 消息
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');

  // 防抖查询小区候选
  useEffect(() => {
    const timer = setTimeout(async () => {
      try {
        const _cq = selectedCityFilter ? `&city=${encodeURIComponent(selectedCityFilter)}` : '';
        const url = communityKeyword
          ? `/api/community/search?keyword=${encodeURIComponent(communityKeyword)}&limit=30${_cq}`
          : `/api/community/search?limit=30${_cq}`;
        const res = await fetch(url);
        const json = await res.json();
        if (json.success) setCommunityOptions(json.data ?? []);
      } catch {
        setCommunityOptions([]);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [communityKeyword, selectedCityFilter]);

  // 点击外部关闭下拉
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (communityRef.current && !communityRef.current.contains(e.target as Node)) {
        setCommunityDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // 自动滚动到底部
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  /** 加载会话列表 */
  const fetchSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/chat?list=sessions');
      const json = await res.json();
      if (json.success) setSessions(json.data ?? []);
    } catch { /* 忽略 */ }
  }, []);

  useEffect(() => { fetchSessions(); }, [fetchSessions]);

  /** 打开历史会话 */
  const openSession = useCallback(async (id: number) => {
    setError('');
    try {
      const res = await fetch(`/api/ai/chat?sessionId=${id}`);
      const json = await res.json();
      if (!json.success) {
        setError(json.error ?? '加载会话失败');
        return;
      }
      setSessionId(id);
      setCommunity(json.data.session.community);
      setCommunityKeyword(json.data.session.community);
      const rows = (json.data.messages ?? []) as {
        id: number; role: string; content: string | null; tool_calls_json: string | null;
      }[];
      const msgs: ChatMsg[] = [];
      for (const row of rows) {
        if (row.role === 'user' && row.content) {
          msgs.push({ role: 'user', content: row.content });
        } else if (row.role === 'assistant' && row.content !== null) {
          msgs.push({ role: 'assistant', content: row.content, tools: [] });
        } else if (row.role === 'tool' && row.tool_calls_json) {
          // 工具轨迹/思考内容挂到最后一条 assistant 消息上
          try {
            const parsed = JSON.parse(row.tool_calls_json) as
              | { reasoning_content?: string }
              | { name: string; ok: boolean; summary: string }[];
            const last = [...msgs].reverse().find(m => m.role === 'assistant');
            if (!last) continue;
            if (!Array.isArray(parsed) && typeof parsed.reasoning_content === 'string') {
              // 思考型模型：思考内容随轨迹一起存储，折叠展示
              last.reasoning = parsed.reasoning_content;
            } else if (Array.isArray(parsed)) {
              last.tools = parsed.map(t => ({
                name: t.name,
                status: t.ok ? 'ok' as const : 'fail' as const,
                summary: t.summary,
              }));
            }
          } catch { /* 忽略轨迹解析失败 */ }
        }
      }
      setMessages(msgs);
    } catch (e) {
      setError(`加载会话失败: ${e}`);
    }
  }, []);

  /** 新建会话 */
  const handleNewChat = () => {
    setSessionId(null);
    setMessages([]);
    setError('');
  };

  /** 删除会话 */
  const handleDeleteSession = async (id: number) => {
    if (!confirm('确认删除该会话及其全部消息？')) return;
    try {
      await fetch(`/api/ai/chat?sessionId=${id}`, { method: 'DELETE' });
      if (sessionId === id) handleNewChat();
      fetchSessions();
    } catch { /* 忽略 */ }
  };

  /** 发送消息（SSE 消费）；小区可选，不选时可咨询通用问题/多小区对比 */
  const send = async (text: string) => {
    const c = community.trim();
    const content = text.trim();
    if (!content || streaming) return;

    setError('');
    setInput('');
    setStreaming(true);

    setMessages(prev => [
      ...prev,
      { role: 'user', content },
      { role: 'assistant', content: '', tools: [], reasoning: '', streaming: true },
    ]);

    // 纯函数式更新最后一条 assistant 消息（StrictMode 下更新函数会双次执行，
    // 必须不可变更新，否则内容/工具卡片会重复追加）
    const updateLastAssistant = (fn: (m: ChatMsg) => ChatMsg) => {
      setMessages(prev => prev.map((m, i) => (i === prev.length - 1 && m.role === 'assistant' ? fn(m) : m)));
    };

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          sessionId: sessionId ?? undefined,
          community: c,
          ...(selectedCityFilter ? { city: selectedCityFilter } : {}),
          message: content,
        }),
      });

      if (!res.ok || !res.body) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error ?? `请求失败 HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let event: { type: string; data: unknown };
          try {
            event = JSON.parse(line.slice(6));
          } catch {
            continue;
          }
          switch (event.type) {
            case 'session': {
              const sid = (event.data as { sessionId: number }).sessionId;
              setSessionId(sid);
              break;
            }
            case 'tool_start': {
              const d = event.data as { name: string; args?: Record<string, unknown> };
              let argsStr = '';
              try {
                argsStr = d.args ? JSON.stringify(d.args, null, 2).slice(0, 400) : '';
              } catch { argsStr = ''; }
              updateLastAssistant(m => ({
                ...m,
                tools: [...(m.tools ?? []), { name: d.name, status: 'running', summary: '查询中...', args: argsStr }],
              }));
              break;
            }
            case 'tool_result': {
              const d = event.data as { name: string; ok: boolean; summary: string };
              updateLastAssistant(m => {
                const tools = [...(m.tools ?? [])];
                const idx = tools.map(t => t.name).lastIndexOf(d.name);
                if (idx >= 0) {
                  tools[idx] = { ...tools[idx], status: d.ok ? 'ok' : 'fail', summary: d.summary };
                }
                return { ...m, tools };
              });
              break;
            }
            case 'reasoning': {
              const d = event.data as string;
              if (d) updateLastAssistant(m => ({ ...m, reasoning: (m.reasoning ?? '') + d }));
              break;
            }
            case 'delta': {
              const d = event.data as string;
              updateLastAssistant(m => ({ ...m, content: m.content + d }));
              break;
            }
            case 'error': {
              const msg = event.data as string;
              setMessages(prev => {
                const last = prev[prev.length - 1];
                if (last?.role === 'assistant' && !last.content) {
                  return [...prev.slice(0, -1), { ...last, streaming: false, content: `⚠️ ${msg}` }];
                }
                return [...prev, { role: 'assistant', content: `⚠️ ${msg}` }];
              });
              break;
            }
            case 'finished': {
              const d = event.data as { content?: string };
              updateLastAssistant(m => ({
                ...m,
                streaming: false,
                // 以服务端消毒后的最终内容为准（剔除编造的图片链接等）
                ...(typeof d.content === 'string' ? { content: d.content } : {}),
              }));
              fetchSessions();
              break;
            }
          }
        }
      }
    } catch (e) {
      const aborted = controller.signal.aborted;
      setMessages(prev => prev.map((m, i) => {
        if (i !== prev.length - 1 || m.role !== 'assistant') return m;
        return {
          ...m,
          streaming: false,
          content: !aborted && !m.content ? `⚠️ 请求异常: ${e}` : m.content,
        };
      }));
    } finally {
      setStreaming(false);
      abortRef.current = null;
      fetchSessions();
    }
  };

  /** 一键购房报告 */
  const handleReport = () => {
    if (!community.trim()) {
      setError('请先选择小区名称');
      return;
    }
    send(buildReportPrompt(community.trim()));
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const canSend = !streaming && !!input.trim();

  return (
    <div className="h-full flex flex-col px-6 py-5">
      {/* 头部说明 + 控制区 */}
      <div className="mb-3">
        <h2 className="text-lg font-bold text-gray-800 flex items-center gap-2">
          <span>🧭</span>购房决策 AI 分析
          <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-600 text-xs font-normal">ReAct 对话式</span>
        </h2>
        <p className="text-xs text-gray-400 mt-1">
          AI 会自主查询库存、失效房源与手记真实价格后作答；工具调用过程可见，支持多轮追问
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-3">
        {/* 小区 combobox */}
        <div className="relative" ref={communityRef}>
          <input
            type="text"
            value={communityKeyword}
            onChange={e => {
              setCommunity(e.target.value);
              setCommunityKeyword(e.target.value);
              setCommunityDropdownOpen(true);
            }}
            onFocus={() => { setCommunityKeyword(community); setCommunityDropdownOpen(true); }}
            placeholder="目标小区（可选，不选可问通用问题）..."
            className="w-56 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          {communityDropdownOpen && communityOptions.length > 0 && (
            <ul className="absolute z-20 mt-1 w-72 max-h-60 overflow-auto bg-white border border-gray-200 rounded-md shadow-lg">
              {communityOptions.map(opt => (
                <li
                  key={opt}
                  onClick={() => {
                    setCommunity(opt);
                    setCommunityKeyword(opt);
                    setCommunityDropdownOpen(false);
                  }}
                  className={`px-3 py-1.5 text-sm cursor-pointer hover:bg-blue-50 ${opt === community ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-700'}`}
                >
                  {opt}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* 历史会话 */}
        <select
          value={sessionId ?? ''}
          onChange={e => {
            const v = e.target.value;
            if (v === '') handleNewChat();
            else openSession(Number(v));
          }}
          className="w-64 px-2 py-2 text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          title="历史会话"
        >
          <option value="">💬 新建会话</option>
          {sessions.map(s => (
            <option key={s.id} value={s.id}>
              {s.community}｜{s.title.slice(0, 14)}（{s.updated_at.slice(5, 16)}）
            </option>
          ))}
        </select>
        {sessionId && (
          <button
            onClick={() => handleDeleteSession(sessionId)}
            className="px-2 py-2 text-xs text-gray-400 hover:text-red-500 transition-colors"
            title="删除当前会话"
          >🗑️</button>
        )}

        <button
          onClick={handleReport}
          disabled={streaming || !community.trim()}
          className="px-4 py-2 text-sm font-medium rounded-md bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
          title="Agent 自动取证并生成三段式购房分析报告"
        >
          🧭 一键购房报告
        </button>
        <button
          onClick={handleNewChat}
          disabled={streaming}
          className="px-3 py-2 text-sm text-gray-600 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-40 transition-colors"
        >
          ➕ 新会话
        </button>
      </div>

      {error && (
        <div className="mb-3 px-4 py-2.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-600">❌ {error}</div>
      )}

      {/* 对话区 */}
      <div className="flex-1 overflow-y-auto bg-white rounded-xl border border-gray-200 shadow-sm px-5 py-4 space-y-3 min-h-0">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-gray-300 py-16">
            <span className="text-6xl mb-4">🤖</span>
            <p className="text-sm text-gray-400">选择小区后提问，例如：</p>
            <div className="mt-3 space-y-1.5 text-left">
              {[
                `${community || '某小区'} 现在挂牌多少套？价格什么水平？`,
                '120平的三居真实成交价大概多少？能砍到多少入手？',
                '帮我对比附近几个小区的流动性和价格',
              ].map(q => (
                <button
                  key={q}
                  onClick={() => { setInput(q); }}
                  className="block px-3 py-1.5 text-xs text-gray-500 bg-gray-50 rounded-lg hover:bg-blue-50 hover:text-blue-600 transition-colors"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, i) => (
            <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] ${msg.role === 'user' ? 'order-1' : ''}`}>
                {msg.role === 'user' ? (
                  <div className="px-4 py-2.5 rounded-2xl rounded-tr-sm bg-blue-500 text-white text-sm whitespace-pre-wrap">
                    {msg.content}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {/* 思考过程（可折叠，生成中默认展开） */}
                    {msg.reasoning && (
                      <ReasoningView text={msg.reasoning} streaming={!!msg.streaming && !msg.content} />
                    )}
                    {/* 数据取证过程（外层容器，执行中展开/完成后折叠，内部可查看每次查询详情） */}
                    {msg.tools && msg.tools.length > 0 && (
                      <ToolProcessView tools={msg.tools} streaming={!!msg.streaming} />
                    )}
                    {msg.content ? (
                      <div className="px-4 py-3 rounded-2xl rounded-tl-sm bg-gray-50 border border-gray-100">
                        <MarkdownView text={msg.content} />
                        {msg.streaming && (
                          <span className="inline-block w-2 h-4 ml-1 align-middle bg-blue-400 animate-pulse" />
                        )}
                      </div>
                    ) : !msg.reasoning && msg.tools?.length === 0 && msg.streaming ? (
                      <div className="px-4 py-2 text-xs text-gray-400">AI 正在思考...</div>
                    ) : null}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        <div ref={chatEndRef} />
      </div>

      {/* 输入区 */}
      <div className="mt-3 flex gap-2 items-end">
        <textarea
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (canSend) send(input);
            }
          }}
          rows={2}
          placeholder={community
            ? `向 AI 提问（Enter 发送，Shift+Enter 换行），目标小区：${community}`
            : '向 AI 提问（Enter 发送，Shift+Enter 换行），未选小区时可咨询通用问题或对比多个小区'}
          className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-50"
          disabled={streaming}
        />
        {streaming ? (
          <button
            onClick={handleStop}
            className="px-5 py-2.5 text-sm font-semibold rounded-lg bg-red-500 text-white hover:bg-red-600 transition-colors"
          >
            ⏹ 停止
          </button>
        ) : (
          <button
            onClick={() => canSend && send(input)}
            disabled={!canSend}
            className="px-5 py-2.5 text-sm font-semibold rounded-lg bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            发送
          </button>
        )}
      </div>
    </div>
  );
}
