/**
 * 模型服务商预设与本机回环端点判定。
 *
 * 设计意图：普通用户不该去背各家 API 的 `baseURL` 和 `provider` 协议名。
 * 预设只负责两件事：
 *   ① 面板点击即填入合理的 `baseURL` / `provider` / 缺省候选模型，不引入新的持久配置键；
 *   ② 识别本机回环服务（Ollama / LM Studio / 本地 vLLM），允许在无 API Key 时直接进入真实模型模式。
 *
 * 纯函数模块，零 vscode / node 依赖，扩展侧、daemon 侧与 webview 面板共用同一份定义。
 */

export type ModelPresetId =
  'deepseek' | 'ollama' | 'siliconflow' | 'dashscope' | 'openrouter' | 'anthropic' | 'custom';

export interface PresetFallbackModel {
  id: string;
  label: string;
}

export interface ModelPreset {
  id: ModelPresetId;
  label: string;
  badge?: string;
  baseURL: string;
  provider: 'openai' | 'anthropic' | 'auto';
  requiresApiKey: boolean;
  keyPlaceholder: string;
  hint: string;
  fallbackModels: readonly PresetFallbackModel[];
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    badge: '推荐',
    baseURL: 'https://api.deepseek.com/v1',
    provider: 'openai',
    requiresApiKey: true,
    keyPlaceholder: 'sk-…（从 DeepSeek 开放平台获取）',
    hint: '官方接口，支持自动同步最新模型列表与账户余额查询。',
    fallbackModels: [
      { id: 'deepseek-flash', label: 'deepseek-flash（快速 · 1M）' },
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro（强推理）' },
    ],
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    badge: '免 Key',
    baseURL: 'http://localhost:11434/v1',
    provider: 'openai',
    requiresApiKey: false,
    keyPlaceholder: '本地运行无需填写 API Key',
    hint: '自动探测本机 11434 端口已安装的 Ollama 模型，数据完全不出本机。',
    fallbackModels: [
      { id: 'qwen2.5-coder:7b', label: 'qwen2.5-coder:7b（编程推荐）' },
      { id: 'deepseek-r1:8b', label: 'deepseek-r1:8b（本地推理）' },
      { id: 'llama3.1:8b', label: 'llama3.1:8b（通用）' },
    ],
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseURL: 'https://api.siliconflow.cn/v1',
    provider: 'openai',
    requiresApiKey: true,
    keyPlaceholder: 'sk-…（硅基流动 API Key）',
    hint: '国内聚合平台，支持 DeepSeek、Qwen 等主流开源模型。',
    fallbackModels: [
      { id: 'deepseek-ai/DeepSeek-V3', label: 'deepseek-ai/DeepSeek-V3' },
      { id: 'deepseek-ai/DeepSeek-R1', label: 'deepseek-ai/DeepSeek-R1' },
      { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', label: 'Qwen/Qwen2.5-Coder-32B-Instruct' },
    ],
  },
  {
    id: 'dashscope',
    label: '阿里云百炼',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    provider: 'openai',
    requiresApiKey: true,
    keyPlaceholder: 'sk-…（百炼 API Key）',
    hint: '通义千问 OpenAI 兼容端点，支持 Qwen-Coder 与推理系列。',
    fallbackModels: [
      { id: 'qwen-coder-plus', label: 'qwen-coder-plus（编程）' },
      { id: 'qwen-plus', label: 'qwen-plus（通用）' },
      { id: 'qwq-plus', label: 'qwq-plus（推理）' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    provider: 'openai',
    requiresApiKey: true,
    keyPlaceholder: 'sk-or-…（OpenRouter API Key）',
    hint: '聚合多家国际模型，保存后自动拉取可用模型列表。',
    fallbackModels: [
      { id: 'deepseek/deepseek-chat', label: 'deepseek/deepseek-chat' },
      { id: 'anthropic/claude-sonnet-4', label: 'anthropic/claude-sonnet-4' },
      { id: 'openai/gpt-4.1', label: 'openai/gpt-4.1' },
    ],
  },
  {
    id: 'anthropic',
    label: 'Claude',
    baseURL: 'https://api.anthropic.com',
    provider: 'anthropic',
    requiresApiKey: true,
    keyPlaceholder: 'sk-ant-…（Anthropic API Key）',
    hint: 'Anthropic Messages 原生协议，支持扩展思考与图片输入。',
    fallbackModels: [
      { id: 'claude-sonnet-4-20250514', label: 'claude-sonnet-4-20250514' },
      { id: 'claude-3-7-sonnet-20250219', label: 'claude-3-7-sonnet-20250219' },
    ],
  },
  {
    id: 'custom',
    label: '自定义',
    baseURL: '',
    provider: 'auto',
    requiresApiKey: false,
    keyPlaceholder: '按自建端点要求填写（本地服务可留空）',
    hint: '支持任意 OpenAI 兼容或 Anthropic 协议的自建网关、LM Studio、vLLM 等。',
    fallbackModels: [],
  },
];

/**
 * 判断 baseURL 是否指向本机回环地址（Ollama / LM Studio / 本地 vLLM 等）。
 *
 * 只放行明确指向本机回环的 http/https 地址，避免把任意局域网或远程未配置 Key 的地址误判为免鉴权。
 */
export function isLoopbackBaseUrl(baseURL?: string): boolean {
  const raw = (baseURL ?? '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function getModelPreset(id?: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((p) => p.id === id);
}

/**
 * 根据当前的 baseURL 与 provider 反推命中的预设，供设置面板高亮与兜底列表使用。
 */
export function detectModelPreset(baseURL?: string, provider?: string): ModelPresetId {
  const trimmed = (baseURL ?? '').trim().replace(/\/+$/, '').toLowerCase();
  const prov = (provider ?? 'auto').trim().toLowerCase();

  if (!trimmed) {
    return prov === 'anthropic' ? 'anthropic' : 'deepseek';
  }

  // 先匹配预设的精确 baseURL（含去掉末尾斜杠的归一）
  for (const preset of MODEL_PRESETS) {
    if (!preset.baseURL) continue;
    const presetBase = preset.baseURL.replace(/\/+$/, '').toLowerCase();
    if (trimmed === presetBase) {
      // DeepSeek 默认 baseURL + provider=anthropic 的特殊回落（见 model.ts#resolveProviderBaseURL）
      if (preset.id === 'deepseek' && prov === 'anthropic') return 'anthropic';
      return preset.id;
    }
  }

  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (host === 'api.deepseek.com') return prov === 'anthropic' ? 'anthropic' : 'deepseek';
    if (host === 'api.siliconflow.cn') return 'siliconflow';
    if (host === 'dashscope.aliyuncs.com') return 'dashscope';
    if (host === 'openrouter.ai') return 'openrouter';
    if (host === 'api.anthropic.com') return 'anthropic';
    if (isLoopbackBaseUrl(trimmed) && (u.port === '11434' || trimmed.includes('11434'))) {
      return 'ollama';
    }
  } catch {
    /* 非法 URL 走 custom */
  }

  return 'custom';
}
