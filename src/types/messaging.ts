/** UI 与 background 的类型化消息协议，所有失败显式返回而不伪装为空数据。 */
import { defineExtensionMessaging } from '@webext-core/messaging';
import type { ImportBackupRequest } from './backup.ts';
import type { LibraryCommand, LibraryDocument, Result } from './core.ts';
import type { BrowserOperation, BrowserSnapshot, OperationReport, SavePreview, TabSource } from './browser.ts';
import type {
  SyncConnectRequest, SyncConnectResult, SyncDeletionDecision, SyncFirstLinkChoice, SyncRunRequest, SyncStatusView,
} from './sync.ts';

interface ProtocolMap {
  'library:get': (options: { readOnly?: boolean } | undefined) => Result<LibraryDocument>;
  'library:mutate': (command: LibraryCommand) => Result<LibraryDocument>;
  'library:import': (request: ImportBackupRequest) => Result<LibraryDocument>;
  'browser:getSnapshot': () => Result<BrowserSnapshot>;
  'browser:previewSave': (source: TabSource) => Result<SavePreview>;
  'browser:operate': (operation: BrowserOperation) => Result<OperationReport>;
  'browser:changed': (version: { epoch: string; sequence: number }) => void;
  'sync:getStatus': () => Result<SyncStatusView>;
  'sync:connect': (request: SyncConnectRequest) => Result<SyncConnectResult>;
  'sync:run': (request: SyncRunRequest) => Result<SyncStatusView>;
  'sync:resolveFirstLink': (choice: SyncFirstLinkChoice) => Result<SyncStatusView>;
  'sync:resolveDeletion': (decision: SyncDeletionDecision) => Result<SyncStatusView>;
  'sync:disconnect': () => Result<SyncStatusView>;
}
/** 所有业务调用统一通过此协议；调用方必须处理返回的失败分支。 */
export const { sendMessage, onMessage } = defineExtensionMessaging<ProtocolMap>();
