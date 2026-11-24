/** 对接 Tab Cove /v1 协议；版本标签和资料库字节均作为不透明值传递。 */
import type { SyncFailure } from '../../../types/sync.ts';
import { SyncProviderError, type SyncProvider } from './provider.ts';

interface ProviderOptions {
  origin: string;
  accessKey: string;
  deviceId: string;
  clientVersion: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* 非 JSON 错误响应仍按状态码分类。 */ }
}

function retryAfterSeconds(headers: Headers): number {
  const value = headers.get('retry-after');
  if (value === null || !/^\d+$/.test(value)) return 60;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : 60;
}

/** 按 HTTP 状态和协议错误码归类失败。保留请求 ID，忽略服务器提供的文案。 */
export function classifyFailure(status: number, headers: Headers, bodyText: string): SyncFailure {
  const code = parseJsonObject(bodyText)?.code;
  const requestId = headers.get('x-request-id');
  const details = {
    status,
    at: new Date().toISOString(),
    ...(typeof code === 'string' && { code }),
    ...(requestId !== null && { requestId }),
  };

  if (status === 401) return { ...details, kind: 'unauthorized' };
  if (status === 403 && code === 'ACCOUNT_DISABLED') return { ...details, kind: 'account-disabled' };
  if (status === 403 && code === 'CLIENT_OUTDATED') return { ...details, kind: 'client-outdated' };
  if (status === 413) return { ...details, kind: 'payload-too-large' };
  if (status === 429) return { ...details, kind: 'rate-limited', retryAfterSeconds: retryAfterSeconds(headers) };
  if (status >= 500) return { ...details, kind: 'server-error' };
  if (status >= 400) return { ...details, kind: 'request-rejected' };
  return { ...details, kind: 'unexpected-response' };
}

async function withNetworkFailure<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new SyncProviderError({ kind: 'network', at: new Date().toISOString() });
  }
}

/**
 * 创建支持条件写的 HTTP provider。源和凭据由调用方准备，timeoutMs 可覆盖默认超时。
 * 请求和正文读取失败统一抛出 SyncProviderError，正常的空库与写冲突用返回值表示。
 */
export function createTabCoveServerProvider({
  origin, accessKey, deviceId, clientVersion, fetch = globalThis.fetch, timeoutMs,
}: ProviderOptions): SyncProvider {
  function request(path: string, defaultTimeout: number, init: RequestInit): Promise<Response> {
    return withNetworkFailure(() => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${accessKey}`);
      headers.set('X-TabCove-Client-Version', clientVersion);
      headers.set('X-TabCove-Device', deviceId);
      return fetch(new URL(path, origin), {
        ...init,
        headers,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs ?? defaultTimeout),
      });
    });
  }

  return {
    kind: 'tabcove-server',
    capabilities: { conditionalWrite: true },

    async verify() {
      const response = await request('/v1/me', 15_000, { method: 'GET' });
      const text = await withNetworkFailure(() => response.text());
      if (response.status === 200) {
        const { keyId, keyLabel, maxPayloadBytes } = parseJsonObject(text) ?? {};
        if (typeof keyId === 'string' && (keyLabel === null || typeof keyLabel === 'string')
          && typeof maxPayloadBytes === 'number' && Number.isSafeInteger(maxPayloadBytes) && maxPayloadBytes > 0) {
          return { accountLabel: keyLabel ?? keyId, maxPayloadBytes };
        }
      }
      throw new SyncProviderError(classifyFailure(response.status, response.headers, text));
    },

    async pull(ifNoneMatch) {
      const response = await request('/v1/library', 25_000, {
        method: 'GET',
        headers: ifNoneMatch === undefined ? undefined : { 'If-None-Match': ifNoneMatch },
      });
      const tag = response.headers.get('etag');
      if (response.status === 200 && tag) {
        const payload = new Uint8Array(await withNetworkFailure(() => response.arrayBuffer()));
        return { status: 'ok', version: tag, payload };
      }
      if (response.status === 304) {
        const version = tag ?? ifNoneMatch;
        if (version) return { status: 'not-modified', version };
      }
      const text = await withNetworkFailure(() => response.text());
      const failure = classifyFailure(response.status, response.headers, text);
      if (failure.status === 404 && failure.code === 'LIBRARY_NOT_FOUND') return { status: 'absent' };
      throw new SyncProviderError(failure);
    },

    async push(payload, expected) {
      const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
      if (expected === null) headers.set('If-None-Match', '*');
      else headers.set('If-Match', expected);
      // Fetch 需要 ArrayBuffer 上的视图；保留切片范围，避免复制常见的普通载荷。
      const body = payload.buffer instanceof ArrayBuffer
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : new Uint8Array(payload);
      const response = await request('/v1/library', 25_000, { method: 'PUT', headers, body });
      const tag = response.headers.get('etag');
      const text = await withNetworkFailure(() => response.text());
      if (response.status === 200 && tag) return { ok: true, version: tag };
      if (response.status === 412) return { ok: false, reason: 'conflict', remoteVersion: tag };
      throw new SyncProviderError(classifyFailure(response.status, response.headers, text));
    },
  };
}
