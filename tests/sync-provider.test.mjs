/** 用注入的 fetch 验证请求和响应边界，无需连接实际服务。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { classifyFailure, createTabCoveServerProvider } from '../src/services/sync/providers/tabCoveServerProvider.ts';
import { SyncProviderError } from '../src/services/sync/providers/provider.ts';

const origin = 'https://sync.example.test:8443';
const key = 'opaque-unit-test-key';
const identity = { keyId: 'test-id', keyLabel: null, maxPayloadBytes: 12_582_912 };

function createProvider(fetch, options) {
  return createTabCoveServerProvider({
    origin, accessKey: key, deviceId: 'test_device', clientVersion: '1.0.4', fetch, ...options,
  });
}

function stubResponses(...responses) {
  const calls = [];
  const provider = createProvider(async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: Object.fromEntries(init.headers), body: init.body, init });
    return responses.shift();
  });
  return { calls, provider };
}

function assertRequest(call, method, path, headers = {}) {
  assert.equal(call.url, origin + path);
  assert.equal(call.method, method);
  assert.deepEqual(call.headers, {
    authorization: `Bearer ${key}`,
    'x-tabcove-client-version': '1.0.4',
    'x-tabcove-device': 'test_device',
    ...headers,
  });
  assert.equal(call.init.cache, 'no-store');
  assert.equal(call.init.credentials, 'omit');
  assert.equal(call.init.redirect, 'error');
  assert.ok(call.init.signal instanceof AbortSignal);
}

function errorResponse(status, code, headers) {
  return Response.json({ code, message: '只按状态和 code 分支', futureField: true }, { status, headers });
}

function isFailure(kind, status, more = {}) {
  return error => {
    assert.ok(error instanceof SyncProviderError);
    const { at, ...details } = error.failure;
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.deepEqual(details, { kind, ...(status !== undefined && { status }), ...more });
    return true;
  };
}

test('verify reads account display name and limits, ignoring added fields and headers', async () => {
  const { provider, calls } = stubResponses(
    Response.json({ ...identity, userId: 'test-user', unknownField: true }, { headers: { 'x-extra': 'ignore' } }),
    Response.json({ ...identity, keyLabel: 'Desktop' }),
  );
  assert.deepEqual(await provider.verify(), { accountLabel: 'test-id', maxPayloadBytes: 12_582_912 });
  assert.deepEqual(await provider.verify(), { accountLabel: 'Desktop', maxPayloadBytes: 12_582_912 });
  calls.forEach(call => {
    assertRequest(call, 'GET', '/v1/me');
    assert.equal(call.body, undefined);
  });
});

test('pull carries opaque versions verbatim and returns the original bytes', async () => {
  const tag = '"41%example"';
  const payload = new Uint8Array([0, 127, 255]);
  const { provider, calls } = stubResponses(
    new Response(payload, { headers: { ETag: tag, 'x-extra': 'ignore' } }),
    new Response(null, { status: 304, headers: { ETag: tag } }),
    new Response(null, { status: 304 }),
    errorResponse(404, 'LIBRARY_NOT_FOUND'),
    errorResponse(404, 'NOT_FOUND'),
  );
  assert.deepEqual(await provider.pull(), { status: 'ok', version: tag, payload });
  assert.deepEqual(await provider.pull(`W/${tag}`), { status: 'not-modified', version: tag });
  assert.deepEqual(await provider.pull(tag), { status: 'not-modified', version: tag });
  assert.deepEqual(await provider.pull(), { status: 'absent' });
  await assert.rejects(provider.pull(), isFailure('request-rejected', 404, { code: 'NOT_FOUND' }));
  assertRequest(calls[0], 'GET', '/v1/library');
  assertRequest(calls[1], 'GET', '/v1/library', { 'if-none-match': `W/${tag}` });
  assertRequest(calls[2], 'GET', '/v1/library', { 'if-none-match': tag });
  assert.ok(calls.every(call => call.body === undefined));
});

test('push sends exactly one write precondition, preserves a sliced body and maps both conflicts', async () => {
  const { provider, calls } = stubResponses(
    Response.json({ version: 41 }, { headers: { ETag: '"41"' } }),
    Response.json({ version: 42, nextField: 'ignored' }, { headers: { ETag: '"42"' } }),
    errorResponse(412, 'VERSION_CONFLICT', { ETag: '"42"' }),
    errorResponse(412, 'VERSION_CONFLICT'),
  );
  const payload = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
  assert.deepEqual(await provider.push(payload, null), { ok: true, version: '"41"' });
  assert.deepEqual(await provider.push(payload, '"41"'), { ok: true, version: '"42"' });
  assert.deepEqual(await provider.push(payload, '"41"'), { ok: false, reason: 'conflict', remoteVersion: '"42"' });
  assert.deepEqual(await provider.push(payload, '"42"'), { ok: false, reason: 'conflict', remoteVersion: null });
  const mediaType = { 'content-type': 'application/octet-stream' };
  assertRequest(calls[0], 'PUT', '/v1/library', { ...mediaType, 'if-none-match': '*' });
  assertRequest(calls[1], 'PUT', '/v1/library', { ...mediaType, 'if-match': '"41"' });
  assert.deepEqual(calls[1].body, new Uint8Array([1, 2, 3]));
});

test('classifyFailure handles protocol errors, unknown codes and non-JSON responses', () => {
  const scenarios = [
    [401, 'UNAUTHORIZED', 'unauthorized'],
    [403, 'ACCOUNT_DISABLED', 'account-disabled'],
    [403, 'CLIENT_OUTDATED', 'client-outdated'],
    [403, 'NEW_CODE', 'request-rejected'],
    [400, 'BAD_REQUEST', 'request-rejected'],
    [404, 'NOT_FOUND', 'request-rejected'],
    [413, 'PAYLOAD_TOO_LARGE', 'payload-too-large'],
    [415, 'UNSUPPORTED_MEDIA_TYPE', 'request-rejected'],
    [428, 'PRECONDITION_REQUIRED', 'request-rejected'],
    [500, 'INTERNAL_ERROR', 'server-error'],
    [503, 'SERVICE_UNAVAILABLE', 'server-error'],
    [302, undefined, 'unexpected-response'],
  ];
  for (const [status, code, expected] of scenarios) {
    const headers = new Headers({ 'x-request-id': 'req-test', 'x-new': 'ignored' });
    const { at, ...failure } = classifyFailure(status, headers, code ? JSON.stringify({ code, message: 'arbitrary text' }) : '<html>');
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.deepEqual(failure, { kind: expected, status, ...(code && { code }), requestId: 'req-test' });
  }
  assert.equal(classifyFailure(503, new Headers(), '<html>').kind, 'server-error');
  assert.equal(classifyFailure(403, new Headers(), '{"code":123}').code, undefined);
});

test('rate limiting uses a non-negative whole number of seconds or the 60-second fallback', () => {
  for (const [header, seconds] of [['0', 0], ['45', 45], [null, 60], ['', 60], ['-1', 60], ['0.5', 60], ['abc', 60], ['1e2', 60]]) {
    const headers = new Headers(header === null ? {} : { 'retry-after': header });
    const failure = classifyFailure(429, headers, '{"code":"RATE_LIMITED"}');
    assert.equal(failure.kind, 'rate-limited');
    assert.equal(failure.retryAfterSeconds, seconds);
  }
});

test('invalid success responses become unexpected-response', async () => {
  const headers = { 'x-request-id': 'req-test' };
  for (const value of [
    { keyLabel: null, maxPayloadBytes: 42 },
    { ...identity, keyLabel: 42 },
    { ...identity, maxPayloadBytes: 0 },
    { ...identity, maxPayloadBytes: 1.5 },
    { ...identity, maxPayloadBytes: '42' },
  ]) {
    const { provider } = stubResponses(Response.json(value, { headers }));
    await assert.rejects(provider.verify(), isFailure('unexpected-response', 200, { requestId: 'req-test' }));
  }
  const { provider } = stubResponses(new Response('oops'), new Response('data'), Response.json({ version: 1 }), new Response(null, { status: 304 }));
  await assert.rejects(provider.verify(), isFailure('unexpected-response', 200));
  await assert.rejects(provider.pull(), isFailure('unexpected-response', 200));
  await assert.rejects(provider.push(new Uint8Array([1]), null), isFailure('unexpected-response', 200));
  await assert.rejects(provider.pull(), isFailure('unexpected-response', 304));
});

test('each request applies the protocol timeout', async t => {
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const { provider } = stubResponses(
    Response.json(identity),
    new Response(null, { status: 304, headers: { ETag: '"1"' } }),
    Response.json({ version: 1 }, { headers: { ETag: '"1"' } }),
  );
  await provider.verify();
  await provider.pull();
  await provider.push(new Uint8Array([1]), null);
  assert.deepEqual(deadlines.mock.calls.map(call => call.arguments), [[15_000], [25_000], [25_000]]);
});

test('timeouts (including while reading) and rejected redirects surface as network failures', async () => {
  let signal;
  const slow = createProvider(async (_url, init) => {
    signal = init.signal;
    await setTimeout(1_000, undefined, { signal });
    assert.fail('expected the configured timeout to abort the request');
  }, { timeoutMs: 1 });
  await assert.rejects(slow.verify(), isFailure('network'));
  assert.equal(signal.reason.name, 'TimeoutError');

  const bodyFailure = createProvider(async () => {
    const stream = new ReadableStream({ start(controller) { controller.error(new DOMException('Timed out', 'TimeoutError')); } });
    return new Response(stream, { headers: { ETag: '"1"' } });
  });
  await assert.rejects(bodyFailure.pull(), isFailure('network'));
  const redirect = createProvider(async () => { throw new TypeError('redirect mode is set to error'); });
  await assert.rejects(redirect.verify(), isFailure('network'));
});
