const platform = typeof process !== 'undefined' && process.platform
  ? process.platform
  : /Mac|iPhone|iPad/.test(navigator.platform) ? 'darwin' : /Win/.test(navigator.platform) ? 'win32' : 'linux';
export const SANS_FONT = platform === 'darwin' ? 'PingFang SC' : platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
const SERIF_FONT = platform === 'darwin' ? 'Songti SC' : platform === 'win32' ? 'SimSun' : 'Noto Serif CJK SC';
export const PRESETS = {
  evergreen: { label: '沉稳绿', title: SANS_FONT, body: SANS_FONT, dark: '102E29', accent: '27765F', soft: 'DDEAE3', paper: 'F7F5EF', text: '20312C', muted: '667A72', highlight: 'D2A548' },
  ink: { label: '科技蓝', title: SANS_FONT, body: SANS_FONT, dark: '111A2E', accent: '356AE6', soft: 'E5ECFA', paper: 'F7F9FD', text: '1D2939', muted: '667085', highlight: '6EA8FE' },
  ochre: { label: '暖金编辑', title: SERIF_FONT, body: SANS_FONT, dark: '2B2118', accent: 'B36B2C', soft: 'F1E4D2', paper: 'FBF7F0', text: '332A22', muted: '7B6B5D', highlight: 'D7A94E' },
  crimson: { label: '酒红提案', title: SANS_FONT, body: SANS_FONT, dark: '321B2B', accent: 'A33E58', soft: 'F3E2E7', paper: 'FCF8F9', text: `34242B`, muted: '7B626B', highlight: 'D6A64B' },
};
const rgb = value => String(value).replace('#', '').toUpperCase();
export const textWidth = text =>
  Array.from(String(text)).reduce((sum, c) => sum + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
export const titleOf = value => typeof value === 'string' ? value : value?.title ?? '';

export function themeFor(args) {
  const base = PRESETS[args.preset] ?? PRESETS.evergreen;
  const custom = args.theme ?? {};
  const theme = { ...base, ...custom };
  for (const key of ['dark', 'accent', 'soft', 'paper', 'text', 'muted', 'highlight']) {
    if (theme[key] && !/^[0-9A-F]{6}$/i.test(theme[key])) throw new Error(`Theme ${key} must be six digit RGB`);
    theme[key] = rgb(theme[key] ?? base[key]);
  }
  theme.title = args.font ?? theme.title ?? SANS_FONT;
  theme.body = args.body_font ?? theme.body ?? theme.title;
  return theme;
}

