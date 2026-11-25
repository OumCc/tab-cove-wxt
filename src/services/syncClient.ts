/** 工作台的同步消息客户端；后台负责访问服务器、保存配置和执行同步。 */
import { sendMessage } from '../types/messaging.ts';
import type { SyncConnectRequest, SyncDeletionDecision, SyncFirstLinkChoice, SyncRunRequest } from '../types/sync.ts';
import { unwrap } from './messageResult.ts';

/** 读取不含凭据的同步状态。 */
export const getSyncStatus = () => unwrap(sendMessage('sync:getStatus'));
/** 在页面获得主机权限后验证凭据；成功时后台接着执行首次关联。 */
export const connectSync = (request: SyncConnectRequest) => unwrap(sendMessage('sync:connect', request));
/** 触发手动同步或报告工作台已可见；结果为本轮结束时的状态。 */
export const requestSync = (reason: SyncRunRequest['reason']) => unwrap(sendMessage('sync:run', { reason }));
/** 提交首次关联选择，只对面板展示的远端版本生效。 */
export const resolveFirstLink = (choice: SyncFirstLinkChoice) => unwrap(sendMessage('sync:resolveFirstLink', choice));
/** 继续或暂停指定版本和本机 revision 对应的删除。 */
export const resolveDeletion = (decision: SyncDeletionDecision) => unwrap(sendMessage('sync:resolveDeletion', decision));
/** 等待进行中的同步并清除本机连接配置、基线及主机权限。 */
export const disconnectSync = () => unwrap(sendMessage('sync:disconnect'));
