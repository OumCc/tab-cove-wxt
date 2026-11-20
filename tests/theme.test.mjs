/** 验证主题 token 写入根元素时可选 glow 的落地与切换清理。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTheme } from '../src/entrypoints/tabCove/theme/applyTheme.ts';
import { findTheme, themes } from '../src/entrypoints/tabCove/theme/registry.ts';

function fakeRoot() {
  const vars = new Map();
  return { vars, dataset: {}, style: { setProperty: (name, value) => vars.set(name, value) } };
}

test('glow is written when defined and reset to transparent when switching away', () => {
  const root = fakeRoot();
  applyTheme(findTheme('aurora'), 'dark', root);
  assert.equal(root.vars.get('--tc-glow'), findTheme('aurora').dark.glow);
  applyTheme(findTheme('graphite'), 'dark', root);
  assert.equal(root.vars.get('--tc-glow'), 'transparent');
  applyTheme(findTheme('aurora'), 'light', root);
  assert.equal(root.vars.get('--tc-glow'), 'transparent');
});

test('every theme mode writes the full token set including glow', () => {
  for (const theme of themes) for (const mode of ['light', 'dark']) {
    const root = fakeRoot();
    applyTheme(theme, mode, root);
    for (const name of ['--tc-board', '--tc-accent', '--tc-space-4', '--tc-glow']) assert.ok(root.vars.get(name), `${theme.id}/${mode} ${name}`);
    assert.equal(root.dataset.theme, theme.id);
  }
});
