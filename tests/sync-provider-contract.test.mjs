/** 对本机开发服务的真实 HTTP 契约。测试会写入专用新用户的资料库。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabCoveServerProvider, classifyFailure } from '../src/services/sync/providers/tabCoveServerProvider.ts';
import { SyncProviderError } from '../src/services/sync/providers/provider.ts';
import { normalizeServerOrigin } from '../src/services/sync/serverAddress.ts';

const { TAB_COVE_SYNC_CONTRACT_ORIGIN, TAB_COVE_SYNC_CONTRACT_KEY } = process.env;
const maxPayloadBytes = 12_582_912;
const deviceId = 'provider-contract';
const clientVersion = '0.0.4';

async function step(label, action) {
  try {
    await action();
  } catch {
    // fetch 和断言携带的诊断只在这里消费，避免测试报告带出服务地址或凭据。
    assert.fail(`${label} failed (check TAB_COVE_SYNC_CONTRACT_ORIGIN and TAB_COVE_SYNC_CONTRACT_KEY)`);
  }
}

async function expectFailure(action, kind, status, code) {
  await assert.rejects(action, error => error instanceof SyncProviderError
    && error.failure.kind === kind && error.failure.status === status && error.failure.code === code);
}

test('Tab Cove server HTTP contract with a new test user', {
  skip: (!TAB_COVE_SYNC_CONTRACT_ORIGIN || !TAB_COVE_SYNC_CONTRACT_KEY)
    && 'Requires TAB_COVE_SYNC_CONTRACT_ORIGIN and TAB_COVE_SYNC_CONTRACT_KEY',
}, async () => {
  const origin = normalizeServerOrigin(TAB_COVE_SYNC_CONTRACT_ORIGIN, { allowInsecureLocal: true });
  assert.ok(origin, 'TAB_COVE_SYNC_CONTRACT_ORIGIN must be a valid server origin');
  const key = TAB_COVE_SYNC_CONTRACT_KEY.trim();
  const provider = createTabCoveServerProvider({ origin, accessKey: key, deviceId, clientVersion });
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  let firstVersion;
  let currentVersion;

  await step('verify 200', async () => {
    const account = await provider.verify();
    assert.equal(account.maxPayloadBytes, maxPayloadBytes);
    assert.equal(typeof account.accountLabel, 'string');
  });
  await step('pull 404 LIBRARY_NOT_FOUND before first write', async () => {
    assert.deepEqual(await provider.pull(), { status: 'absent' });
  });
  await step('push 412 without ETag while absent', async () => {
    assert.deepEqual(await provider.push(bytes, '"1"'), { ok: false, reason: 'conflict', remoteVersion: null });
  });
  await step('create 200', async () => {
    const result = await provider.push(bytes, null);
    assert.ok(result.ok && result.version);
    firstVersion = result.version;
  });
  await step('pull 200 with unchanged bytes and ETag', async () => {
    assert.deepEqual(await provider.pull(), { status: 'ok', version: firstVersion, payload: bytes });
  });
  await step('pull 304', async () => {
    assert.deepEqual(await provider.pull(firstVersion), { status: 'not-modified', version: firstVersion });
  });
  await step('conditional update 200', async () => {
    const result = await provider.push(bytes, firstVersion);
    assert.ok(result.ok && result.version);
    assert.notEqual(result.version, firstVersion);
    currentVersion = result.version;
  });
  await step('stale write and duplicate creation 412 with ETag', async () => {
    const conflict = { ok: false, reason: 'conflict', remoteVersion: currentVersion };
    assert.deepEqual(await provider.push(bytes, firstVersion), conflict);
    assert.deepEqual(await provider.push(bytes, null), conflict);
  });
  await step('missing precondition 428', async () => {
    const response = await fetch(new URL('/v1/library', origin), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${key}`,
        'X-TabCove-Device': deviceId,
        'X-TabCove-Client-Version': clientVersion,
        'Content-Type': 'application/octet-stream',
      },
      body: bytes,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    });
    assert.equal(response.status, 428);
    const failure = classifyFailure(response.status, response.headers, await response.text());
    assert.equal(failure.kind, 'request-rejected');
    assert.equal(failure.code, 'PRECONDITION_REQUIRED');
  });
  await step('invalid key 401', async () => {
    const unauthorized = createTabCoveServerProvider({ origin, accessKey: 'invalid-contract-key', deviceId, clientVersion });
    await expectFailure(() => unauthorized.verify(), 'unauthorized', 401, 'UNAUTHORIZED');
  });
  await step('oversized payload 413', async () => {
    await expectFailure(
      () => provider.push(new Uint8Array(maxPayloadBytes + 1), currentVersion),
      'payload-too-large', 413, 'PAYLOAD_TOO_LARGE',
    );
  });
});
