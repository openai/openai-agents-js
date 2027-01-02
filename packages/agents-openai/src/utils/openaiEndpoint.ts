function endpointURL(
  baseURL: string | URL | undefined,
  transport: 'http' | 'websocket',
): URL | undefined {
  if (!baseURL) {
    return undefined;
  }

  try {
    const url = new URL(baseURL);
    if (url.port) {
      return undefined;
    }
    if (
      url.protocol === 'https:' ||
      (transport === 'websocket' && url.protocol === 'wss:')
    ) {
      return url;
    }
  } catch {
    return undefined;
  }
}

export function isOfficialOpenAIEndpoint(
  baseURL: string | URL | undefined,
  transport: 'http' | 'websocket',
): boolean {
  return endpointURL(baseURL, transport)?.hostname === 'api.openai.com';
}

const regionalHost = /^(ae|au|ca|eu|gb|in|jp|kr|sg|us)\.api\.openai\.com$/;

export function isRegionalOpenAIBaseURL(
  baseURL: string,
  transport: 'http' | 'websocket' = 'http',
): boolean {
  const url = endpointURL(baseURL, transport);
  return (
    url !== undefined &&
    regionalHost.test(url.hostname) &&
    (url.href === `${url.origin}/v1` || url.href === `${url.origin}/v1/`)
  );
}

// Regional stream validation is independent of request defaults and trace ID policies.
export function requiresChatCompletionFinishReason(
  responseURL: string,
): boolean {
  const host = endpointURL(responseURL, 'http')?.hostname;
  return host === 'api.openai.com' || regionalHost.test(host ?? '');
}
