/**
 * AI 模型预设（纯数据，无 Node 依赖，前后端均可安全引用）
 */

/** 可选的通义千问视觉模型（供系统设置页下拉提示用） */
export const QWEN_VL_MODEL_PRESETS = [
  'qwen-vl-max-latest',
  'qwen-vl-max',
  'qwen-vl-plus-latest',
  'qwen-vl-plus',
  'qwen2.5-vl-72b-instruct',
  'qwen2.5-vl-32b-instruct',
];

/** 可选的通义千问文本/推理模型（AI 分析 Agent 使用，需支持 tool-calling） */
export const QWEN_TEXT_MODEL_PRESETS = [
  'qwen-max',
  'qwen-plus',
  'qwen-turbo',
  'qwen2.5-72b-instruct',
  'qwen2.5-32b-instruct',
];
