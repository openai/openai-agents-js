function endpointHostname(
  baseURL: string | URL | undefined,
  transport: 'http' | 'websocket',
): string | undefined {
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
      return url.hostname;
    }
  } catch {
    return undefined;
  }
}

export function isOfficialOpenAIEndpoint(
  baseURL: string | URL | undefined,
  transport: 'http' | 'websocket',
): boolean {
  return endpointHostname(baseURL, transport) === 'api.openai.com';
}

// Regional stream validation is independent of request defaults and trace ID policies.
export function requiresChatCompletionFinishReason(
  responseURL: string,
): boolean {
  const host = endpointHostname(responseURL, 'http');
  return (
    host === 'api.openai.com' ||
    /^(ae|au|ca|eu|gb|in|jp|kr|sg|us)\.api\.openai\.com$/.test(host ?? '')
  );
}
