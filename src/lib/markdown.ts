import MarkdownIt from 'markdown-it';

// Model output must not navigate the WebView, execute HTML or issue image requests.
const md = new MarkdownIt({ html: false, breaks: true, linkify: true });
md.renderer.rules.image = (tokens, i) => `[${md.utils.escapeHtml(tokens[i].content || 'изображение')}]`;
md.renderer.rules.link_open = (tokens, i, _options, env) => {
  const href = tokens[i].attrGet('href') ?? '';
  // Markdown links cannot nest.
  env.external = /^https?:\/\//i.test(href) && URL.canParse(href);
  if (!env.external) return '<span>';
  const url = md.utils.escapeHtml(new URL(href).href);
  return `<button type="button" role="link" class="ref" data-url="${url}" title="${url}">`;
};
md.renderer.rules.link_close = (_tokens, _i, _options, env) => (env.external ? '</button>' : '</span>');

// The controls live outside the scrollable pre, and carry no duplicate code.
// A single delegated handler on the thread handles all visible snippets.
const fence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, i, options, env, renderer) => {
  const pre = fence(tokens, i, options, env, renderer);
  if (!env.controls) return pre;
  const language = md.utils.escapeHtml(tokens[i].info.trim().split(/\s+/, 1)[0].slice(0, 24));
  return `<div class="snippet"><div class="code-bar"><span class="ellipsis">${language || 'Код'}</span>` +
    '<button type="button" class="wrap" aria-pressed="false" aria-label="Перенос строк">Перенос</button>' +
    '<button type="button" aria-label="Скопировать код" aria-live="polite">Копировать</button></div>' + pre + '</div>\n';
};

export const markdown = (source: string, controls = false) => md.render(source, { controls });

// Parse together (references can appear later), but keep unchanged DOM blocks mounted.
export function markdownBlocks(source: string) {
  const env = {};
  const tokens = md.parse(source, env);
  const blocks: string[] = [];
  let start = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.level !== 0 || token.nesting === 1) continue;
    blocks.push(md.renderer.render(tokens.slice(start, i + 1), md.options, env));
    start = i + 1;
  }
  return blocks;
}
