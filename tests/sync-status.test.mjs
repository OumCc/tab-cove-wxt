/** 服务器地址、状态门控和同步记录的纯规则。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBaselineRecord, parseSettingsRecord } from '../src/services/sync/records.ts';
import { hostPermissionPattern, normalizeServerOrigin } from '../src/services/sync/serverAddress.ts';
import { backoffDelayMs, canAutoRun, isRetryable, phaseForFailure } from '../src/services/sync/status.ts';
import { projectLibrary } from '../src/services/sync/projection.ts';

const at = '2026-11-24T08:00:00.000Z';
const development = { allowInsecureLocal: true };

test('生产环境只接受 HTTPS 源，规范化主机、尾斜杠和默认端口', () => {
  assert.equal(normalizeServerOrigin(' https://203.0.113.10/ '), 'https://203.0.113.10');
  assert.equal(normalizeServerOrigin('HTTPS://EXAMPLE.TEST:443/'), 'https://example.test');
  assert.equal(normalizeServerOrigin('https://EXAMPLE.TEST:8443'), 'https://example.test:8443');
  assert.equal(normalizeServerOrigin('https://[2001:db8::1]:443'), 'https://[2001:db8::1]');
  for (const input of [
    'https://203.0.113.10/v1', 'http://203.0.113.10', 'http://127.0.0.1:3000', 'http://localhost',
    'https://example.test/./', 'https://example.test//', 'https://example.test?', 'https://example.test/#',
    'https://user:pass@example.test', 'https://@example.test', 'https://example.test\\',
    'https:///example.test', 'https://example.test:65536', 'example.test', 'ftp://example.test',
  ]) assert.equal(normalizeServerOrigin(input), null, input);
});

test('开发环境仅额外接受本机 HTTP，权限模式不含端口', () => {
  assert.equal(normalizeServerOrigin('http://127.0.0.1:3000', development), 'http://127.0.0.1:3000');
  assert.equal(normalizeServerOrigin('http://LOCALHOST:80/', development), 'http://localhost');
  for (const input of ['http://example.test', 'http://localhost.example.test', 'http://[::1]:3000']) {
    assert.equal(normalizeServerOrigin(input, development), null, input);
  }
  assert.equal(hostPermissionPattern('http://127.0.0.1:3000'), 'http://127.0.0.1/*');
  assert.equal(hostPermissionPattern('https://[2001:db8::1]:8443'), 'https://[2001:db8::1]/*');
});

test('状态表逐行决定自动、手动和扩展更新是否运行', () => {
  const cases = [
    [{ phase: 'disconnected' }, false, false],
    [{ phase: 'idle' }, true, true],
    [{ phase: 'syncing' }, true, true],
    [{ phase: 'error', failure: { kind: 'network', at } }, true, true],
    [{ phase: 'error', failure: { kind: 'remote-invalid', at } }, false, true],
    ...['awaiting-first-link', 'awaiting-deletion', 'paused', 'needs-upgrade', 'needs-reauthorization',
      'credentials-invalid', 'account-disabled'].map(phase => [{ phase }, false, true]),
  ];
  for (const [status, auto, manual] of cases) {
    for (const trigger of ['alarm', 'startup', 'local-change', 'workspace-visible']) {
      assert.equal(canAutoRun(status, trigger, Date.parse(at)), auto, `${status.phase} / ${trigger}`);
    }
    for (const trigger of ['manual', 'extension-updated']) {
      assert.equal(canAutoRun(status, trigger, Date.parse(at)), manual, `${status.phase} / ${trigger}`);
    }
  }
  const limited = { phase: 'error', failure: { kind: 'rate-limited', at }, retryAt: at };
  for (const trigger of ['alarm', 'startup', 'local-change', 'workspace-visible', 'manual', 'extension-updated']) {
    assert.equal(canAutoRun(limited, trigger, Date.parse(at) - 1), false);
    assert.equal(canAutoRun(limited, trigger, Date.parse(at)), true);
  }
});

test('失败映射与退避遵循设计表', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(backoffDelayMs), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
  const special = {
    unauthorized: 'credentials-invalid', 'account-disabled': 'account-disabled',
    'client-outdated': 'needs-upgrade', 'remote-unsupported': 'needs-upgrade', 'permission-missing': 'needs-reauthorization',
  };
  const retryable = ['network', 'server-error', 'rate-limited', 'retry-exhausted', 'storage-failed'];
  const nonRetryable = ['payload-too-large', 'remote-invalid', 'merge-invalid', 'local-unavailable', 'request-rejected', 'unexpected-response'];
  for (const kind of [...retryable, ...nonRetryable, ...Object.keys(special)]) {
    assert.equal(phaseForFailure(kind), special[kind] ?? 'error', kind);
    assert.equal(isRetryable(kind), retryable.includes(kind), kind);
  }
});

test('无效设置明确返回 invalid，并保留合法设备标识', () => {
  const deviceId = 'stable_device-123';
  const settings = { schema: 1, deviceId, status: { phase: 'disconnected' } };
  assert.deepEqual(parseSettingsRecord(settings), { kind: 'valid', record: settings });
  for (const invalid of [undefined, null, [], { ...settings, deviceId: 'invalid token' }]) {
    assert.deepEqual(parseSettingsRecord(invalid), { kind: 'invalid' });
  }
  for (const broken of [
    { schema: 2, deviceId }, { ...settings, status: { phase: 'future' } },
    { ...settings, status: { phase: 'idle', lastSuccessAt: 'unknown time' } },
    { ...settings, connection: { serverOrigin: 'https://example.test/path' } },
  ]) assert.deepEqual(parseSettingsRecord(broken), { kind: 'invalid', deviceId });
});

test('基线记录校验版本、引用、未知字段结构和待确认推送', () => {
  const base = projectLibrary({ schemaVersion: 1, revision: 0, spaces: [], preferences: { saveDisposition: 'ask', restoreMode: 'ask' } }, null);
  base.dataExtra = { tags: [{ name: '保留' }] };
  const record = { schema: 1, linkId: 'connection-id', base, remoteVersion: 'opaque', localRevision: 0, syncedAt: at };
  const pending = { content: base, localRevision: 2 };
  const provisional = { ...record, base: null, remoteVersion: null, localRevision: null, syncedAt: null, pending };
  for (const valid of [record, { ...record, pending }, provisional]) {
    assert.deepEqual(parseBaselineRecord(valid), { kind: 'valid', record: valid });
  }
  const dangling = { ...base, tabs: [{ id: 't', collectionId: 'missing', title: 'T', url: 'https://example.test', order: 'a0', extra: {} }] };
  for (const invalid of [
    undefined, [], { ...record, schema: 2 }, { ...record, linkId: '' }, { ...record, remoteVersion: null },
    { ...record, localRevision: -1 }, { ...record, syncedAt: null }, { ...record, base: dangling },
    { ...record, base: { ...base, dataExtra: [] } }, { ...record, pending: { ...pending, localRevision: NaN } },
    { ...provisional, pending: undefined }, { ...provisional, remoteVersion: 'opaque' },
  ]) assert.deepEqual(parseBaselineRecord(invalid), { kind: 'invalid' });
});
