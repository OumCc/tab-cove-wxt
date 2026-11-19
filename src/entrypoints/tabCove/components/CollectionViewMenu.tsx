/** 工作台工具栏的收藏布局切换入口。 */
import { Menu } from '@mantine/core';
import { IconCheck, IconChevronDown, IconLayout } from '@tabler/icons-react';
import { t } from '../../../i18n/index.ts';
import type { CollectionView } from '../../../types/uiPreferences.ts';

const options = [
  { value: 'card', label: 'Card' },
  { value: 'compact', label: 'Compact' },
  { value: 'list', label: 'List' },
] as const;

/** 标记当前布局，并在用户选择其他布局时提交新值。 */
export function CollectionViewMenu({ view, onChange }: { view: CollectionView; onChange(view: CollectionView): void }) {
  return <Menu position="bottom-end" withinPortal width={144} checkIcon={<IconCheck size={14} aria-hidden="true" />}>
    <Menu.Target>
      <button type="button" className="view-trigger">
        <IconLayout size={16} aria-hidden="true" />
        {t('View')}
        <IconChevronDown size={13} aria-hidden="true" />
      </button>
    </Menu.Target>
    <Menu.Dropdown>
      <Menu.RadioGroup value={view}>
        {options.map(({ value, label }) => <Menu.RadioItem key={value} value={value} onChange={() => onChange(value)} closeMenuOnClick>
          {t(label)}
        </Menu.RadioItem>)}
      </Menu.RadioGroup>
    </Menu.Dropdown>
  </Menu>;
}
