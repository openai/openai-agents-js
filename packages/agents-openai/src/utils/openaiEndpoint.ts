import type { OpenAIClient } from '../openaiClient';

// A caller-supplied client can reroute a request after the adapter builds it.
export const providerOwnedClients = new WeakSet<OpenAIClient>();

export function isOfficialOpenAIEndpoint(
  baseURL: string | URL | undefined,
  transport: 'http' | 'websocket',
): boolean {
  if (!baseURL) {
    return false;
  }

  try {
    const parsedURL = new URL(baseURL);
    if (parsedURL.hostname !== 'api.openai.com' || parsedURL.port.length > 0) {
      return false;
    }

    if (transport === 'http') {
      return parsedURL.protocol === 'https:';
    }

    return parsedURL.protocol === 'https:' || parsedURL.protocol === 'wss:';
  } catch {
    return false;
  }
}

// Match the global and regional API roots supported by the client's dataResidency option.
export function isOpenAIBaseURL(baseURL: string): boolean {
  try {
    // The client strips the query and fragment before appending a path only
    // when the base contains a query. Otherwise it joins with a slash first.
    const hasQuery = baseURL.includes('?');
    const root = new URL(
      hasQuery || baseURL.endsWith('/') ? baseURL : `${baseURL}/`,
    );
    if (hasQuery) {
      root.search = '';
      root.hash = '';
    }
    return /^https:\/\/(?:(?:us|eu|ae|au|in|jp)\.)?api\.openai\.com\/v1\/?$/.test(
      root.href,
    );
  } catch {
    return false;
  }
}
