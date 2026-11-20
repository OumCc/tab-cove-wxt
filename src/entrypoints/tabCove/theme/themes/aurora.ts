/** 极光苔：取自绿色能量球意象。暗色为冷青绿墨黑配暖荧光黄绿，以光晕与光边表现光源；浅色为纸白配深橄榄，荧光绿只做品牌点缀。 */
import type { ThemeDefinition } from '../tokens.ts';

export const aurora: ThemeDefinition = {
  id: 'aurora',
  name: 'Aurora',
  description: 'Mossy dark with a soft lime glow.',
  light: {
    sidebar: '#eef2e4', board: '#f6f8f0', panel: '#f6f8f0', surface: '#ffffff', elevated: '#ffffff',
    border: '#dfe5d2', borderStrong: '#c6cfb4',
    text: '#3b4632', textStrong: '#1a2213', textMuted: '#65715a', textSubtle: '#9aa48c',
    hover: '#e7ecdb', selected: '#dfe7cc',
    accent: '#557514', accentHover: '#4a6611', onAccent: '#ffffff',
    brand: '#b8d64a', onBrand: '#1a2213', danger: '#c0453a', onSpace: '#ffffff',
    spaceColors: ['#6a8f1a', '#2f8f6e', '#b8891c', '#3d8597', '#8466b0'],
  },
  dark: {
    // 暗部取冷青绿（色相约 150°），与暖黄绿 accent 拉开冷暖；两侧栏比中间更暗，形成暗角。
    sidebar: '#070d0b', board: '#0b1411', panel: '#090f0d', surface: '#121c16', elevated: '#16211a',
    border: '#1f2d24', borderStrong: '#2f4234',
    text: '#bfcab0', textStrong: '#e4ebd3', textMuted: '#869683', textSubtle: '#58695c',
    hover: '#17221b', selected: '#1e2c22',
    accent: '#b5d14a', accentHover: '#c6e04f', onAccent: '#141c08',
    brand: '#c6e04f', onBrand: '#141c08', danger: '#f08a7a', onSpace: '#0c110a',
    spaceColors: ['#b5d14a', '#5fc29a', '#e3b95a', '#7fb6c2', '#b9a4dc'],
    glow: '#c6e04f',
  },
};
