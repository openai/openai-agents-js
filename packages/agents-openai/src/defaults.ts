import { setSkillClientProvider } from '@openai/agents-core/utils/internal';
import OpenAI from 'openai';
import { loadEnv } from '@openai/agents-core/_shims';
import METADATA from './metadata';
import type { OpenAIClient } from './openaiClient';

export const DEFAULT_OPENAI_API = 'responses';
export const DEFAULT_OPENAI_MODEL = 'gpt-5.6-luna';
export const DEFAULT_OPENAI_RESPONSES_TRANSPORT = 'http';

let _defaultOpenAIAPI = DEFAULT_OPENAI_API;
let _defaultOpenAIResponsesTransport = DEFAULT_OPENAI_RESPONSES_TRANSPORT;
let _defaultOpenAIClient: OpenAIClient | undefined;
let _defaultOpenAIKey: string | undefined = undefined;
let _defaultTracingApiKey: string | undefined = undefined;

export function setTracingExportApiKey(key: string) {
  _defaultTracingApiKey = key;
}

export function getTracingExportApiKey(): string | undefined {
  return _defaultTracingApiKey ?? loadEnv().OPENAI_API_KEY;
}

export function shouldUseResponsesByDefault() {
  return _defaultOpenAIAPI === 'responses';
}

export function shouldUseResponsesWebSocketByDefault() {
  return _defaultOpenAIResponsesTransport === 'websocket';
}

export function setOpenAIAPI(value: 'chat_completions' | 'responses') {
  _defaultOpenAIAPI = value;
}

export function setOpenAIResponsesTransport(value: 'http' | 'websocket') {
  _defaultOpenAIResponsesTransport = value;
}

export function setDefaultOpenAIClient(client: OpenAIClient) {
  _defaultOpenAIClient = client;
  setSkillClientProvider(() => getDefaultOpenAIClient<OpenAI>());
}

export function getDefaultOpenAIClient<
  TClient extends OpenAIClient = OpenAIClient,
>(): TClient | undefined {
  return _defaultOpenAIClient as TClient | undefined;
}

export function setDefaultOpenAIKey(key: string) {
  _defaultOpenAIKey = key;
  setSkillClientProvider(
    () =>
      getDefaultOpenAIClient<OpenAI>() ??
      new OpenAI({ apiKey: getDefaultOpenAIKey() }),
  );
}

export function getDefaultOpenAIKey(): string | undefined {
  return _defaultOpenAIKey ?? loadEnv().OPENAI_API_KEY;
}

export function getDefaultOpenAIWebSocketBaseURL(): string | undefined {
  return loadEnv().OPENAI_WEBSOCKET_BASE_URL;
}

export const HEADERS = {
  'User-Agent': `Agents/JavaScript ${METADATA.version}`,
};
