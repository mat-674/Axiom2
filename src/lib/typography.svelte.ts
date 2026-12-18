const system = "system-ui, 'Segoe UI', sans-serif";
const sans = {
  'IBM Plex Sans': `'IBM Plex Sans Variable', ${system}`,
  Inter: `'Inter Variable', ${system}`,
  Системный: system,
};
const mono = "'Cascadia Mono', Consolas, monospace";

function role(
  id: string,
  label: string,
  families: Record<string, string>,
  sizes: number[],
  defaultSize: number,
) {
  const choices = Object.keys(families);
  const saved = localStorage.getItem(`font:${id}`) ?? '';
  const size = Number(localStorage.getItem(`size:${id}`));
  return {
    id,
    label,
    families,
    choices,
    sizes,
    defaultSize,
    family: choices.includes(saved) ? saved : choices[0],
    size: sizes.includes(size) ? size : defaultSize,
  };
}

export const fonts = $state([
  role(
    'display',
    'Заголовки',
    { Unbounded: `'Unbounded Variable', ${sans['IBM Plex Sans']}`, ...sans },
    [24, 26, 28, 30, 32, 34],
    28,
  ),
  role('ui', 'Интерфейс', sans, [12, 13, 14, 15], 13),
  role('chat', 'Сообщения', sans, [13, 14, 15, 16, 17, 18, 19, 20], 15),
  role(
    'mono',
    'Код',
    { 'IBM Plex Mono': `'IBM Plex Mono', ${mono}`, Системный: mono },
    [11, 12, 13, 14, 15, 16, 17, 18],
    13,
  ),
]);

export function applyFonts() {
  const { style } = document.documentElement;
  for (const { id, family, families, size } of fonts) {
    style.setProperty(`--${id}`, families[family]);
    style.setProperty(`--${id}-size`, `${size}px`);
    localStorage.setItem(`font:${id}`, family);
    localStorage.setItem(`size:${id}`, String(size));
  }
}
