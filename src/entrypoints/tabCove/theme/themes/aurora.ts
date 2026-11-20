/** 极光苔：取自绿色能量球意象。暗色为绿调墨黑配克制的荧光黄绿与微弱光晕；浅色为纸白配深橄榄，荧光绿只做品牌点缀。 */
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
    sidebar: '#0c110a', board: '#10160d', panel: '#10160d', surface: '#172012', elevated: '#1a2414',
    border: '#253220', borderStrong: '#36472b',
    text: '#bfcab0', textStrong: '#e4ebd3', textMuted: '#8b9a7b', textSubtle: '#5f6d53',
    hover: '#1d2817', selected: '#24321b',
    accent: '#b5d14a', accentHover: '#c6e04f', onAccent: '#141c08',
    brand: '#c6e04f', onBrand: '#141c08', danger: '#f08a7a', onSpace: '#0c110a',
    spaceColors: ['#b5d14a', '#5fc29a', '#e3b95a', '#7fb6c2', '#b9a4dc'],
    glow: 'rgba(181, 209, 74, 0.12)',
  },
};
