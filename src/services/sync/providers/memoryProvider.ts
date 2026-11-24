/** 共享内存中的条件写后端，用于双设备场景和可重复的请求故障。 */
import type { SyncFailure } from '../../../types/sync.ts';
import { SyncProviderError } from './provider.ts';
import type { SyncProvider } from './provider.ts';

interface MemoryProviderOptions { accountLabel?: string; maxPayloadBytes?: number; now?: () => number }
type FailureDetails = Omit<SyncFailure, 'at'>;

/** 每次创建得到独立的云端状态，可供多台设备共用。写入和拉取都复制载荷。 */
export function createMemoryProvider({
  accountLabel = 'Memory account', maxPayloadBytes = 12 * 1024 * 1024, now = () => 0,
}: MemoryProviderOptions = {}) {
  let sequence = 0;
  let remote: { version: string; payload: Uint8Array } | undefined;
  let loseResponse = false;
  const failures: Record<'verify' | 'pull' | 'push', FailureDetails[]> = { verify: [], pull: [], push: [] };

  function throwFailure(failure: FailureDetails): never {
    throw new SyncProviderError({ ...failure, at: new Date(now()).toISOString() });
  }

  function checkFailure(operation: keyof typeof failures) {
    const failure = failures[operation].shift();
    if (failure) throwFailure(failure);
  }

  function store(payload: Uint8Array) {
    const version = `"${++sequence}"`;
    remote = { version, payload: new Uint8Array(payload) };
    return version;
  }

  const provider: SyncProvider = {
    kind: 'tabcove-server',
    capabilities: { conditionalWrite: true },
    async verify() {
      checkFailure('verify');
      return { accountLabel, maxPayloadBytes };
    },
    async pull(ifNoneMatch) {
      checkFailure('pull');
      if (!remote) return { status: 'absent' };
      const { version, payload } = remote;
      if (ifNoneMatch === version) return { status: 'not-modified', version };
      return { status: 'ok', version, payload: new Uint8Array(payload) };
    },
    async push(payload, expected) {
      checkFailure('push');
      if (payload.byteLength > maxPayloadBytes) throwFailure({ kind: 'payload-too-large', status: 413, code: 'PAYLOAD_TOO_LARGE' });
      const remoteVersion = remote?.version ?? null;
      if (expected !== remoteVersion) return { ok: false, reason: 'conflict', remoteVersion };
      const version = store(payload);
      if (loseResponse) {
        loseResponse = false;
        throwFailure({ kind: 'network' });
      }
      return { ok: true, version };
    },
  };

  return {
    ...provider,
    /** 让指定操作在修改云端前抛出一次结构化失败，可带任意状态码。 */
    failNext(operation: keyof typeof failures, failure: FailureDetails) { failures[operation].push(failure); },
    /** 下一次条件写成功提交后模拟连接中断。 */
    loseNextPushResponse() { loseResponse = true; },
    /** 模拟外部更新或清空，允许设置无法解码的原始载荷。 */
    replaceRemote(payload: Uint8Array | null): string | null {
      if (payload !== null) return store(payload);
      remote = undefined;
      return null;
    },
  };
}
