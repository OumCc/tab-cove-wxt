/** 同步后端提供按版本读取和条件写入的二进制载荷接口。 */
import type { SyncFailure } from '../../../types/sync.ts';

/** 304 只提供版本，缺失是首次创建或云端清空的正常结果。 */
export type SyncPullResult = { status: 'ok'; version: string; payload: Uint8Array }
  | { status: 'not-modified'; version: string }
  | { status: 'absent' };

/** 写冲突附带云端当前版本，没有云端资料库时为 null。 */
export type SyncPushResult = { ok: true; version: string }
  | { ok: false; reason: 'conflict'; remoteVersion: string | null };

/** 版本标签视为不透明字符串，后端无需理解同步文档。 */
export interface SyncProvider {
  readonly kind: 'tabcove-server';
  readonly capabilities: { conditionalWrite: boolean };
  /** 验证凭据并读取界面显示名与上传上限。 */
  verify(): Promise<{ accountLabel: string; maxPayloadBytes: number }>;
  /** 可用已有版本跳过未变化的正文。 */
  pull(ifNoneMatch?: string): Promise<SyncPullResult>;
  /** expected 为 null 时仅在云端尚无资料库时创建。 */
  push(payload: Uint8Array, expected: string | null): Promise<SyncPushResult>;
}

/** 统一承载结构化后端失败，保留状态码和请求 ID。 */
export class SyncProviderError extends Error {
  override name = 'SyncProviderError';
  readonly failure: SyncFailure;

  constructor(failure: SyncFailure) {
    super(failure.kind);
    this.failure = failure;
  }
}
