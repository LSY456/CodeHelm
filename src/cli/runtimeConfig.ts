/**
 * CLI 共享 I/O 抽象与运行时模型配置解析（Spec 009）。
 *
 * 优先级（由高到低）：
 *  1. CLI 显式参数（--api-key / --model / --base-url / --provider / --preset）
 *  2. 环境变量（CODEHELM_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY 等）
 *  3. 用户级持久化配置（~/.codehelm/config.json）
 *  4. 服务商预设默认值与内置出厂缺省值
 */
import { DEFAULT_MODEL_BASE_URL, DEFAULT_MODEL_ID } from '../modelCatalog';
import {
  detectModelPreset,
  getModelPreset,
  isLoopbackBaseUrl,
  type ModelPresetId,
} from '../modelPresets';
import { loadUserConfig, type UserConfigProvider, type UserWebConfig } from '../daemon/userConfig';

export interface CliOutputStream {
  write(chunk: string): boolean | void;
}

export interface CliIO {
  stdout: CliOutputStream;
  stderr: CliOutputStream;
  cwd: string;
  env: NodeJS.ProcessEnv;
  userConfigPath?: string;
}

export function createDefaultCliIO(): CliIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    env: process.env,
  };
}

export interface CliModelFlagOverrides {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  provider?: UserConfigProvider;
  preset?: string;
  maxToolRounds?: number;
  maxContextTokens?: number;
  temperature?: number;
  fakeModel?: boolean;
}

export type ConfigValueSource = 'cli' | 'env' | 'user-config' | 'preset' | 'default';

export interface ResolvedCliModelConfig {
  apiKey: string;
  apiKeySource: ConfigValueSource | 'none';
  hasApiKey: boolean;
  provider: UserConfigProvider;
  preset: ModelPresetId;
  baseURL: string;
  model: string;
  isLoopback: boolean;
  canRunRealModel: boolean;
  maxToolRounds?: number;
  maxContextTokens?: number;
  temperature?: number;
  fakeModel: boolean;
  userConfig: UserWebConfig;
}

function parseProviderValue(raw?: string): UserConfigProvider | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'openai' || v === 'anthropic' || v === 'auto') return v;
  return undefined;
}

function pickEnvApiKey(
  env: NodeJS.ProcessEnv,
  providerHint?: UserConfigProvider,
): { key: string; envName: string } | undefined {
  const ordered =
    providerHint === 'anthropic'
      ? ['CODEHELM_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY']
      : ['CODEHELM_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
  for (const name of ordered) {
    const val = env[name]?.trim();
    if (val) return { key: val, envName: name };
  }
  return undefined;
}

export function resolveCliModelConfig(
  flags: CliModelFlagOverrides = {},
  opts: { env?: NodeJS.ProcessEnv; userConfigPath?: string } = {},
): ResolvedCliModelConfig {
  const env = opts.env ?? process.env;
  const userConfig = loadUserConfig(opts.userConfigPath);

  const rawPreset = flags.preset?.trim() || env.CODEHELM_PRESET?.trim() || userConfig.preset;
  const explicitPreset = getModelPreset(rawPreset);

  const envProvider = parseProviderValue(env.CODEHELM_PROVIDER);
  const provider: UserConfigProvider =
    flags.provider ??
    envProvider ??
    userConfig.provider ??
    explicitPreset?.provider ??
    (env.ANTHROPIC_API_KEY?.trim() && !env.CODEHELM_API_KEY?.trim() && !env.DEEPSEEK_API_KEY?.trim()
      ? 'anthropic'
      : 'auto');

  const rawBase =
    flags.baseURL?.trim() ||
    env.CODEHELM_BASE_URL?.trim() ||
    userConfig.baseURL?.trim() ||
    explicitPreset?.baseURL ||
    (provider === 'anthropic' ? 'https://api.anthropic.com' : DEFAULT_MODEL_BASE_URL);
  const baseURL = rawBase.replace(/\/+$/, '');

  const detectedPreset: ModelPresetId = explicitPreset
    ? explicitPreset.id
    : detectModelPreset(baseURL, provider);
  const effectivePreset = getModelPreset(detectedPreset);

  const defaultModelForPreset =
    effectivePreset?.fallbackModels[0]?.id ??
    (provider === 'anthropic' ? 'claude-sonnet-4-20250514' : DEFAULT_MODEL_ID);

  const model =
    flags.model?.trim() ||
    env.CODEHELM_MODEL?.trim() ||
    userConfig.model?.trim() ||
    defaultModelForPreset;

  let apiKey = '';
  let apiKeySource: ResolvedCliModelConfig['apiKeySource'] = 'none';
  if (flags.apiKey !== undefined && flags.apiKey.trim().length > 0) {
    apiKey = flags.apiKey.trim();
    apiKeySource = 'cli';
  } else {
    const fromEnv = pickEnvApiKey(env, provider);
    if (fromEnv) {
      apiKey = fromEnv.key;
      apiKeySource = 'env';
    } else if (userConfig.apiKey && userConfig.apiKey.trim().length > 0) {
      apiKey = userConfig.apiKey.trim();
      apiKeySource = 'user-config';
    }
  }

  const fakeModel = Boolean(flags.fakeModel);
  const isLoopback = isLoopbackBaseUrl(baseURL);
  const hasApiKey = apiKey.length > 0;
  const canRunRealModel = fakeModel || hasApiKey || isLoopback;

  return {
    apiKey,
    apiKeySource,
    hasApiKey,
    provider,
    preset: detectedPreset,
    baseURL,
    model,
    isLoopback,
    canRunRealModel,
    maxToolRounds: flags.maxToolRounds ?? userConfig.maxToolRounds,
    maxContextTokens: flags.maxContextTokens ?? userConfig.maxContextTokens,
    temperature: flags.temperature ?? userConfig.temperature,
    fakeModel,
    userConfig,
  };
}

/** 脱敏展示密钥来源（绝不输出密钥明文或前后缀）。 */
export function describeApiKeySource(cfg: ResolvedCliModelConfig): string {
  if (!cfg.hasApiKey) {
    return cfg.isLoopback ? '未配置（本机回环端点免 Key）' : '未配置';
  }
  switch (cfg.apiKeySource) {
    case 'cli':
      return '已配置（来源：CLI --api-key）';
    case 'env':
      return '已配置（来源：环境变量）';
    case 'user-config':
      return '已配置（来源：~/.codehelm/config.json）';
    default:
      return '已配置';
  }
}
