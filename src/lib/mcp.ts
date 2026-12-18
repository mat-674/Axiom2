export const modes = {
  direct: 'Напрямую',
  codemode: 'Через код',
  deferred: 'Через поиск',
  hidden: 'Скрыть',
} as const;
export type Exposure = keyof typeof modes;
export type McpServer = {
  name: string;
  target: string;
  enabled: boolean;
  local: boolean;
  graph: boolean;
  exposure: Exposure;
};
export type ServerList = { revision: string; servers: McpServer[] };
export type ProfileServers = ServerList & { detected: { name: string; path: string }[]; indexed?: boolean };
export type Report = {
  name: string;
  project: boolean;
  state: 'connected' | 'disabled' | 'failed' | 'needs-auth';
  tools: string[];
  resources: boolean;
  reason: string;
};
export type Reports = { servers: Report[]; errors: number };
export type ServerConfig = Record<string, unknown>;
export type Change = { name: string } & (
  | { action: 'enable'; enabled: boolean }
  | { action: 'exposure'; mode: string }
  | { action: 'preset' | 'remove' }
  | { action: 'add'; config: ServerConfig }
  | { action: 'import'; from: string }
);

// Only split a local MCP program and its arguments. Backslashes are literal Windows paths.
export function localServer(line: string) {
  line = line.trim();
  if (!line || /[\r\n]/.test(line)) throw Error('Укажите одну команду запуска MCP-сервера.');
  const tokens: string[] = [];
  let value = '',
    quote = '',
    started = false;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = '';
      else value += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(value);
      value = '';
      started = false;
    } else {
      value += char;
      started = true;
    }
  }
  if (quote) throw Error('Закройте кавычки в команде.');
  if (started) tokens.push(value);
  const [command, ...args] = tokens;
  if (!command) throw Error('Укажите программу.');
  return { command, args };
}

function object(v: unknown): v is ServerConfig {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function jsonServers(text: string): { name: string; config: ServerConfig }[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw Error('Проверьте синтаксис JSON.');
  }
  if (!object(data)) throw Error('Ожидается объект JSON.');
  if (typeof data.command === 'string' || typeof data.url === 'string') return [{ name: '', config: data }];
  const map = data.mcpServers ?? data.servers ?? data;
  if (!object(map) || !Object.keys(map).length) throw Error('В JSON нет MCP-серверов.');
  return Object.entries(map).map(([name, config]) => {
    if (!object(config)) throw Error('Ожидается сервер с command или url.');
    return { name, config };
  });
}
