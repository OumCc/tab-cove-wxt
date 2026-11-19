/** 可备份的本机界面偏好及布局值校验。 */
import type { LanguagePreference } from '../i18n/core.ts';

/** 用户选择的明暗模式；`system` 跟随操作系统。 */
export type ColorMode = 'light' | 'dark' | 'system';

/** 所有空间共用的收藏标签布局。 */
export type CollectionView = 'card' | 'compact' | 'list';

/** 在读取本机偏好和备份时识别受支持的布局。 */
export function isCollectionView(value: unknown): value is CollectionView {
  return value === 'card' || value === 'compact' || value === 'list';
}

/** 保存和备份的界面偏好；未知主题由主题注册表降级。 */
export interface UiPreferences {
  themeId: string;
  language: LanguagePreference;
  colorMode: ColorMode;
  sidebarCollapsed: boolean;
  collectionView: CollectionView;
}
