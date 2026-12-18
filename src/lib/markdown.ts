import MarkdownIt from 'markdown-it';

// Model output must not navigate the WebView, execute HTML or issue image requests.
const md = new MarkdownIt({ html: false, breaks: true, linkify: false });
md.renderer.rules.image = (tokens, i) => `[${md.utils.escapeHtml(tokens[i].content || 'изображение')}]`;
md.renderer.rules.link_open = (tokens, i) =>
  `<span class="ref" title="${md.utils.escapeHtml(tokens[i].attrGet('href') || '')}">`;
md.renderer.rules.link_close = () => '</span>';
export const markdown = (source: string) => md.render(source);
