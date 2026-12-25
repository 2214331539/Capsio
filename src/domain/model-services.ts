import type { AIProtocol, ModelSettings as AISettings } from './workspace';

export type ModelService = {
  id: string;
  name: string;
  provider: AIProtocol;
  endpoints: { name: string; url: string }[];
};

/** Service branding is separate from the wire protocol. Models always come from the service. */
export const modelServices: ModelService[] = [
  {
    id: 'capsio',
    name: 'Capsio 官方模型',
    provider: 'openai',
    endpoints: [{ name: '协作服务器', url: 'http://127.0.0.1:8081' }],
  },
  {
    // Signs in with a ChatGPT plan; the Agent engine sends requests from this computer.
    id: 'chatgpt',
    name: 'ChatGPT 账号（Plus / Pro）',
    provider: 'chatgpt',
    endpoints: [{ name: 'ChatGPT', url: 'https://chatgpt.com/backend-api/codex' }],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    provider: 'openai',
    endpoints: [{ name: '默认', url: 'https://api.openai.com/v1' }],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    provider: 'anthropic',
    endpoints: [{ name: '默认', url: 'https://api.anthropic.com/v1' }],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    provider: 'gemini',
    endpoints: [{ name: '默认', url: 'https://generativelanguage.googleapis.com/v1beta' }],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    provider: 'openai',
    endpoints: [{ name: '默认', url: 'https://api.deepseek.com/v1' }],
  },
  {
    id: 'qwen',
    name: '通义千问',
    provider: 'openai',
    endpoints: [
      { name: '中国内地', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { name: '国际', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    ],
  },
  {
    id: 'moonshot',
    name: 'Moonshot · Kimi',
    provider: 'openai',
    endpoints: [
      { name: '中国内地', url: 'https://api.moonshot.cn/v1' },
      { name: '国际', url: 'https://api.moonshot.ai/v1' },
    ],
  },
  {
    id: 'doubao',
    name: '豆包 · 火山方舟',
    provider: 'openai',
    endpoints: [{ name: '默认', url: 'https://ark.cn-beijing.volces.com/api/v3' }],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    provider: 'openai',
    endpoints: [
      { name: '中国内地', url: 'https://open.bigmodel.cn/api/paas/v4' },
      { name: '国际', url: 'https://api.z.ai/api/paas/v4' },
    ],
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    provider: 'openai',
    endpoints: [
      { name: '中国内地', url: 'https://api.siliconflow.cn/v1' },
      { name: '国际', url: 'https://api.siliconflow.com/v1' },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    provider: 'openai',
    endpoints: [{ name: '默认', url: 'https://openrouter.ai/api/v1' }],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    provider: 'ollama',
    endpoints: [{ name: '本地', url: 'http://127.0.0.1:11434' }],
  },
  { id: 'custom', name: '自定义服务商', provider: 'openai', endpoints: [] },
];

export function serviceFor(value: Pick<AISettings, 'serviceId' | 'provider' | 'endpoint'>) {
  return (
    modelServices.find((service) => service.id === value.serviceId) ??
    modelServices.find(
      (service) =>
        service.provider === value.provider &&
        service.endpoints.some(
          (endpoint) => endpoint.url.replace(/\/$/, '') === value.endpoint.replace(/\/$/, ''),
        ),
    ) ??
    modelServices[modelServices.length - 1]
  );
}
