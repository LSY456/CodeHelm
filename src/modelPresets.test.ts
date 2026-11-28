import { describe, expect, it } from 'vitest';
import {
  MODEL_PRESETS,
  detectModelPreset,
  getModelPreset,
  isLoopbackBaseUrl,
} from './modelPresets';

describe('modelPresets（服务商预设与本机回环判定）', () => {
  it('isLoopbackBaseUrl 只认本机回环 http/https 地址', () => {
    expect(isLoopbackBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://localhost:8443/v1')).toBe(true);

    expect(isLoopbackBaseUrl('')).toBe(false);
    expect(isLoopbackBaseUrl('https://api.deepseek.com/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://192.168.1.10:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('file://localhost/etc/passwd')).toBe(false);
    expect(isLoopbackBaseUrl('not-a-url')).toBe(false);
  });

  it('detectModelPreset 正确识别所有预设与自定义端点', () => {
    expect(detectModelPreset('', 'auto')).toBe('deepseek');
    expect(detectModelPreset('https://api.deepseek.com/v1', 'auto')).toBe('deepseek');
    expect(detectModelPreset('https://api.deepseek.com/v1', 'anthropic')).toBe('anthropic');
    expect(detectModelPreset('', 'anthropic')).toBe('anthropic');
    expect(detectModelPreset('http://localhost:11434/v1', 'openai')).toBe('ollama');
    expect(detectModelPreset('http://127.0.0.1:11434/v1', 'auto')).toBe('ollama');
    expect(detectModelPreset('https://api.siliconflow.cn/v1', 'openai')).toBe('siliconflow');
    expect(detectModelPreset('https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai')).toBe(
      'dashscope',
    );
    expect(detectModelPreset('https://openrouter.ai/api/v1', 'openai')).toBe('openrouter');
    expect(detectModelPreset('https://api.anthropic.com', 'anthropic')).toBe('anthropic');
    expect(detectModelPreset('https://my-gateway.internal/v1', 'openai')).toBe('custom');
  });

  it('内置预设 id 唯一且可通过 getModelPreset 取回', () => {
    const ids = MODEL_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(getModelPreset('ollama')?.requiresApiKey).toBe(false);
    expect(getModelPreset('deepseek')?.requiresApiKey).toBe(true);
    expect(getModelPreset('unknown')).toBeUndefined();
  });
});
