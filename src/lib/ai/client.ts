/**
 * 通用 AI 客户端（OpenAI 兼容接口）
 *
 * 统一管理系统中配置的 AI 服务，供验证码识别（视觉）与数据分析（文本）复用。
 * 视觉与文本使用两套独立提供商配置，可分别使用不同的服务商：
 *
 * 视觉（验证码识别）：
 *   qwenApiKey  / QWEN_API_KEY / DASHSCOPE_API_KEY  # API Key
 *   qwenModel   / QWEN_VL_MODEL                     # 模型（默认 qwen-vl-max-latest）
 *   qwenBaseUrl / QWEN_BASE_URL                     # 接口地址
 *
 * 文本（AI 分析）：
 *   textApiKey  / TEXT_API_KEY                      # API Key（留空回退视觉配置）
 *   qwenTextModel / QWEN_TEXT_MODEL                 # 模型（默认 qwen-max）
 *   textBaseUrl / TEXT_BASE_URL                     # 接口地址（留空回退视觉配置）
 *
 * 配置优先级：调用方 overrides > settings.json（系统设置页）> 环境变量 > 默认值。
 * 每次调用都会重新读取 settings.json，在系统设置页修改配置后无需重启即生效。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const SETTINGS_FILE = path.join(os.homedir(), 'bk_spider_data', 'settings.json');

export const DEFAULT_AI_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const DEFAULT_AI_MODEL = 'qwen-vl-max-latest';
/** AI 分析 Agent 使用的文本模型（需支持 tool-calling） */
export const DEFAULT_AI_TEXT_MODEL = 'qwen-max';

// 模型预设与前端共享（见 src/lib/ai/presets.ts，纯数据无 Node 依赖）
export { QWEN_VL_MODEL_PRESETS } from './presets';

/** 单次调用级配置覆盖（优先级最高） */
export interface AiConfigOverrides {
  apiKey?: string;
  baseURL?: string;
  model?: string;
}

export interface AiConfig {
  apiKey: string | null;
  baseURL: string;
  model: string;
}

/** 读取 settings.json（不存在/损坏时返回空对象） */
export function readSavedSettings(): Record<string, unknown> {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
    }
  } catch {
    // 设置文件损坏时静默降级
  }
  return {};
}

function pick(...candidates: (string | undefined)[]): string | null {
  for (const c of candidates) {
    if (c) return c; // 跳过 undefined 和空字符串
  }
  return null;
}

/**
 * 解析视觉（验证码识别）配置，优先级：overrides > settings.json > 环境变量 > 默认值。
 * 每次调用重新读取 settings.json，改设置后无需重启。
 */
export function resolveAiConfig(overrides: AiConfigOverrides = {}): AiConfig {
  const saved = readSavedSettings() as Record<string, string>;
  return {
    apiKey: pick(
      overrides.apiKey,
      saved.qwenApiKey,
      process.env.QWEN_API_KEY,
      process.env.DASHSCOPE_API_KEY
    ),
    baseURL:
      pick(overrides.baseURL, saved.qwenBaseUrl, process.env.QWEN_BASE_URL) ?? DEFAULT_AI_BASE_URL,
    model: pick(overrides.model, saved.qwenModel, process.env.QWEN_VL_MODEL) ?? DEFAULT_AI_MODEL,
  };
}

/**
 * 解析文本分析（AI 分析 Agent）配置，与视觉提供商独立。
 * textApiKey / textBaseUrl 留空时自动回退视觉（qwen*）配置，兼容单一提供商场景。
 */
export function resolveTextConfig(overrides: AiConfigOverrides = {}): AiConfig {
  const saved = readSavedSettings() as Record<string, string>;
  return {
    apiKey: pick(
      overrides.apiKey,
      saved.textApiKey,
      process.env.TEXT_API_KEY,
      saved.qwenApiKey,
      process.env.QWEN_API_KEY,
      process.env.DASHSCOPE_API_KEY
    ),
    baseURL:
      pick(
        overrides.baseURL,
        saved.textBaseUrl,
        process.env.TEXT_BASE_URL,
        saved.qwenBaseUrl,
        process.env.QWEN_BASE_URL
      ) ?? DEFAULT_AI_BASE_URL,
    model: pick(overrides.model, saved.qwenTextModel, process.env.QWEN_TEXT_MODEL) ?? DEFAULT_AI_TEXT_MODEL,
  };
}

/** 是否已配置视觉模型 API Key（验证码识别可用性） */
export function hasAiApiKey(overrides: AiConfigOverrides = {}): boolean {
  return !!resolveAiConfig(overrides).apiKey;
}

/** 是否已配置文本分析 API Key（含回退到视觉配置的情况） */
export function hasTextApiKey(overrides: AiConfigOverrides = {}): boolean {
  return !!resolveTextConfig(overrides).apiKey;
}

export type AiContent =
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'text'; text: string };

export interface AiCallOptions {
  maxTokens?: number;
  /** 请求超时毫秒数（默认 30s） */
  timeoutMs?: number;
  /** 单次调用级配置覆盖 */
  overrides?: AiConfigOverrides;
}

export interface AiCallResult {
  text: string;
  latencyMs: number;
}

/** 通用调用：发送图文混合内容，返回模型原始文本与耗时 */
export async function callAi(content: AiContent[], options: AiCallOptions = {}): Promise<AiCallResult> {
  const { apiKey, baseURL, model } = resolveAiConfig(options.overrides);
  if (!apiKey) {
    throw new Error('未配置 AI API Key（请在系统设置页填写，或设置 QWEN_API_KEY 环境变量）');
  }

  const reqStart = Date.now();
  const resp = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
    body: JSON.stringify({
      model,
      temperature: 0,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      messages: [{ role: 'user', content }],
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    // 提取 DashScope/OpenAI 风格的错误信息
    let detail = body.slice(0, 200);
    try {
      const errObj = JSON.parse(body);
      detail = errObj.error?.message || errObj.message || detail;
    } catch {
      // 保留原始文本
    }
    throw new Error(`AI 请求失败 HTTP ${resp.status}: ${detail}`);
  }

  const data = (await resp.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return {
    text: data.choices?.[0]?.message?.content?.trim() ?? '',
    latencyMs: Date.now() - reqStart,
  };
}

/** 便捷方法：纯文本调用 */
export async function callAiText(prompt: string, options: AiCallOptions = {}): Promise<AiCallResult> {
  return callAi([{ type: 'text', text: prompt }], options);
}

/** 便捷方法：单张 JPEG（base64）+ 文本的视觉调用 */
export async function callAiVision(
  base64Jpeg: string,
  prompt: string,
  options: AiCallOptions = {}
): Promise<AiCallResult> {
  return callAi(
    [
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } },
      { type: 'text', text: prompt },
    ],
    options
  );
}

/**
 * 连通性测试：发送一条纯文本消息，验证 API Key / 模型 / 接口地址是否可用。
 * @returns success + 可读的结果描述（含延迟与模型回复或错误详情）
 */
export async function testAiConnection(
  overrides: AiConfigOverrides = {}
): Promise<{ success: boolean; message: string; latencyMs?: number }> {
  const { apiKey, model } = resolveAiConfig(overrides);
  if (!apiKey) {
    return { success: false, message: '未配置 API Key，请先填写后再测试' };
  }

  try {
    const { text, latencyMs } = await callAiText('请只回复两个字：正常', {
      maxTokens: 16,
      overrides,
    });
    const reply = text || '(空回复)';
    return {
      success: true,
      latencyMs,
      message: `连通成功，模型「${model}」响应 ${latencyMs}ms，回复：${reply.slice(0, 30)}`,
    };
  } catch (e) {
    return {
      success: false,
      message: `${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

// ─── 多轮对话 + tool-calling + 流式（AI 分析 Agent 使用） ─────────────────────

/** OpenAI 风格工具调用 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 多轮消息（含 tool 结果），供 chat/completions 使用 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** 思考型模型（deepseek-reasoner/qwen3 thinking 等）的思考内容，多轮时必须回传，否则 400 */
  reasoning_content?: string;
}

/** 工具 schema（OpenAI function 定义） */
export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

/** 流式过程中的增量片段 */
export interface ChatStreamChunk {
  contentDelta?: string;
  reasoningDelta?: string;
  toolCallDelta?: { index: number; id?: string; name?: string; argsDelta?: string };
}

/** 单轮流式调用的最终聚合结果 */
export interface ChatAssistantResult {
  content: string;
  /** 思考内容（思考型模型才有） */
  reasoningContent: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  latencyMs: number;
}

export interface StreamAiChatOptions {
  messages: ChatMessage[];
  /** 传入则启用 tool-calling */
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  /** 整轮流式调用超时毫秒数（默认 180s，覆盖多轮工具调用场景） */
  timeoutMs?: number;
  /** 外部中断信号（如用户点击停止） */
  signal?: AbortSignal;
}

/**
 * 多轮流式对话：调用 OpenAI 兼容 chat/completions（stream: true），
 * 逐块 yield 内容/工具调用增量，最终返回聚合后的 assistant 消息。
 * 使用 resolveTextConfig 的独立文本提供商配置，与验证码视觉模型互不影响。
 */
export async function* streamAiChat(
  options: StreamAiChatOptions
): AsyncGenerator<ChatStreamChunk, ChatAssistantResult, void> {
  const { apiKey, baseURL, model: textModel } = resolveTextConfig();
  if (!apiKey) {
    throw new Error('未配置 AI API Key（请在系统设置页填写，或设置 QWEN_API_KEY 环境变量）');
  }

  const reqStart = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180000);
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onExternalAbort);

  try {
    const resp = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: textModel,
        stream: true,
        temperature: options.temperature ?? 0.2,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
        messages: options.messages,
        ...(options.tools?.length
          ? { tools: options.tools, tool_choice: 'auto' as const }
          : {}),
      }),
    });

    if (!resp.ok || !resp.body) {
      const body = await resp.text().catch(() => '');
      let detail = body.slice(0, 200);
      try {
        const errObj = JSON.parse(body);
        detail = errObj.error?.message || errObj.message || detail;
      } catch {
        // 保留原始文本
      }
      throw new Error(`AI 请求失败 HTTP ${resp.status}: ${detail}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let finishReason: string | null = null;
    const toolAcc = new Map<number, { id?: string; name?: string; args: string }>();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (payload === '[DONE]') continue;
        let obj: {
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: {
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }[];
            };
          }>;
        };
        try {
          obj = JSON.parse(payload);
        } catch {
          continue;
        }
        const choice = obj.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta;
        if (delta?.reasoning_content) {
          reasoning += delta.reasoning_content;
          yield { reasoningDelta: delta.reasoning_content };
        }
        if (delta?.content) {
          content += delta.content;
          yield { contentDelta: delta.content };
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const acc = toolAcc.get(idx) ?? { args: '' };
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name = tc.function.name;
            if (tc.function?.arguments) acc.args += tc.function.arguments;
            toolAcc.set(idx, acc);
            yield {
              toolCallDelta: {
                index: idx,
                id: tc.id,
                name: tc.function?.name,
                argsDelta: tc.function?.arguments,
              },
            };
          }
        }
      }
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, acc]) => ({
        id: acc.id ?? `call_${i}`,
        type: 'function' as const,
        function: { name: acc.name ?? '', arguments: acc.args || '{}' },
      }));

    return { content, reasoningContent: reasoning, toolCalls, finishReason, latencyMs: Date.now() - reqStart };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
