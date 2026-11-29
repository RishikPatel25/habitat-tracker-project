export const THEME_DEFAULT = { preset: 'obsidian', appearance: 'dark', accent: '#557c66', background: '#000000', surface: '#080808', density: 'comfortable' };
export const THEME_PALETTES = {
  midnight: { dark: ['#080a0f', '#11151c', '#f2f4f8', '#a4aab5', '#303640', '#d9dee8'], light: ['#f1f2f4', '#ffffff', '#20252c', '#5b6470', '#d9dde2', '#596575'] },
  obsidian: { dark: ['#000000', '#080808', '#f5f5f5', '#a6a6a6', '#262626', '#e5e7eb'], light: ['#f1f1f1', '#ffffff', '#202020', '#5b5b5b', '#d5d5d5', '#303030'] },
  'clean-light': { dark: ['#111318', '#191c22', '#f3f4f6', '#a7adb7', '#343941', '#cbd2dd'], light: ['#f3f5f7', '#ffffff', '#20252c', '#5b6470', '#d7dce2', '#364152'] },
  violet: { dark: ['#111019', '#191724', '#f3f0ff', '#b4aec7', '#373148', '#a78bfa'], light: ['#f5f3fa', '#ffffff', '#292333', '#625b70', '#ddd7e8', '#7653c6'] },
  sage: { dark: ['#1d241f', '#272f29', '#eff4ed', '#aebcae', '#414c43', '#8eb49a'], light: ['#f0f2eb', '#fbfcf8', '#25302a', '#59675f', '#d1d9d1', '#557c66'] },
  ocean: { dark: ['#08151b', '#10232b', '#e8f5f5', '#a2bbbb', '#29444d', '#52a8a0'], light: ['#eef6f5', '#fbffff', '#223a3a', '#5a7473', '#d2e1df', '#287c78'] },
  rose: { dark: ['#171015', '#24181f', '#f6edf2', '#b9a3af', '#44313c', '#dc7b9c'], light: ['#f8f0f4', '#fffafd', '#352530', '#715d69', '#e6d8e1', '#b44d73'] },
};
export const THEME_PRESET_ORDER = ['obsidian', 'midnight', 'violet', 'sage', 'ocean', 'rose', 'clean-light'];
export const THEME_PRESET_LABELS = { obsidian: 'Obsidian', midnight: 'Midnight', violet: 'Amethyst', sage: 'Sage', ocean: 'Ocean', rose: 'Rosewood', 'clean-light': 'Porcelain' };
export const THEME_PREFERRED_APPEARANCE = { obsidian: 'dark', midnight: 'dark', violet: 'dark', sage: 'light', ocean: 'dark', rose: 'dark', 'clean-light': 'light' };

export function validHex(value) { return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value); }

export function normalizeTheme(raw, legacy) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const theme = { ...THEME_DEFAULT, ...source };
  if (!THEME_PALETTES[theme.preset]) theme.preset = THEME_DEFAULT.preset;
  if (!['light', 'dark'].includes(source.appearance)) theme.appearance = legacy === 'light' ? 'light' : THEME_DEFAULT.appearance;
  if (!validHex(theme.accent)) theme.accent = THEME_DEFAULT.accent;
  if (!validHex(theme.background) || !validHex(theme.surface)) {
    const palette = THEME_PALETTES[theme.preset][theme.appearance];
    theme.background = palette[0]; theme.surface = palette[1];
  }
  if (!['compact', 'comfortable', 'spacious'].includes(theme.density)) theme.density = 'comfortable';
  delete theme.glassMode;
  return theme;
}

export function relativeLuminance(hex) {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function contrastColor(background) {
  const light = relativeLuminance(background), whiteContrast = 1.05 / (light + 0.05), darkContrast = (light + 0.05) / 0.05;
  return whiteContrast >= darkContrast ? '#ffffff' : '#111318';
}

export function mutedColor(background) {
  const light = relativeLuminance(background); let chosen = 128, best = Infinity;
  for (let value = 0; value <= 255; value++) {
    const channel = value.toString(16).padStart(2, '0'), luminance = relativeLuminance(`#${channel}${channel}${channel}`);
    const ratio = (Math.max(light, luminance) + 0.05) / (Math.min(light, luminance) + 0.05);
    if (ratio >= 4.5 && Math.abs(value - 128) < best) { chosen = value; best = Math.abs(value - 128); }
  }
  const channel = chosen.toString(16).padStart(2, '0');
  return `#${channel}${channel}${channel}`;
}

export function paletteFor(theme) {
  const palette = THEME_PALETTES[theme.preset][theme.appearance];
  return {
    background: theme.background, surface: theme.surface, text: contrastColor(theme.surface), muted: mutedColor(theme.surface),
    bodyText: contrastColor(theme.background), bodyMuted: mutedColor(theme.background), border: palette[4], accent: theme.accent,
  };
}

export const rgbFromHex = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16)).join(',');
export const accentForeground = (hex) => contrastColor(hex);
