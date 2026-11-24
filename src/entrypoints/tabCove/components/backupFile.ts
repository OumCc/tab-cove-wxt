/** 备份下载在页面执行，只读取资料库快照和界面偏好。 */
import { getLibrary } from '../../../services/core.ts';
import { serializeBackup } from '../../../services/libraryBackup.ts';
import { getUiPreferences } from '../../../store/uiPreferences.ts';

/** 生成当前资料库的 JSON 备份并发起浏览器下载，不修改资料库。 */
export async function downloadLibraryBackup(): Promise<void> {
  const library = await getLibrary({ readOnly: true });
  const preferences = getUiPreferences();
  const exportedAt = new Date().toISOString();
  const text = serializeBackup(library, preferences, exportedAt);
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  anchor.href = url;
  anchor.download = `tab-cove-backup-${exportedAt.replaceAll(':', '-')}.json`;
  try { document.body.append(anchor); anchor.click(); }
  finally {
    anchor.remove();
    // 给浏览器留出解析下载链接的时间，再释放对象 URL。
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
