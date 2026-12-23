// Axiom RPC workers only. The Android bridge atomically replaces the route
// in tmpfs. Never put a token in a prompt, command argument or session.
import { readFile } from 'node:fs/promises';

export default async function axiomProxy(pi) {
  const file = process.env.AXIOM2_PROXY_FILE;
  const initial = process.env.AXIOM2_PROXY;
  delete process.env.AXIOM2_PROXY;
  delete process.env.AXIOM2_PROXY_FILE;
  const provider = 'axiom-cliproxy';
  const command = 'axiom-proxy-v1';
  let registered = false;
  async function refresh() {
    const route = file ? await readFile(file, 'utf8') : initial;
    if (!route) {
      if (registered) pi.unregisterProvider(provider);
      registered = false;
      return;
    }
    if (!/^\d{1,5}:[a-f0-9]{32}$/.test(route)) throw Error('Некорректный адрес CLIProxyAPI');
    const [port, apiKey] = route.split(':');
    const host = process.platform === 'linux' ? '192.0.2.2' : '127.0.0.1';
    const baseUrl = `http://${host}:${port}/v1`;
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw Error(`CLIProxyAPI: HTTP ${res.status}`);
    const { data } = await res.json();
    const models = data
      .filter((m) => typeof m.id === 'string' && m.id)
      .map(({ id }) => ({
        id,
        name: id,
        input: ['text', 'image'],
        reasoning: false,
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }));
    if (models.length)
      pi.registerProvider(provider, { name: 'CLIProxyAPI', api: 'openai-completions', baseUrl, apiKey, models });
    else if (registered) pi.unregisterProvider(provider);
    registered = models.length > 0;
  }
  // Android publishes a new direct connection to the guest's private profile
  // before requesting this refresh. No provider data travels in the prompt.
  if (process.platform === 'linux') {
    const providers = 'axiom-providers-v1';
    pi.registerCommand(providers, {
      description: 'Axiom2 local provider catalog',
      async handler(_args, ctx) {
        if (!ctx.isIdle() || ctx.hasPendingMessages()) throw Error('Дождитесь завершения ответа.');
        await ctx.modelRegistry.refresh({ allowNetwork: false });
        ctx.ui.setStatus(providers, 'ok');
      },
    });
  }
  pi.registerCommand(command, {
    description: 'Axiom2 proxy catalog',
    async handler(_args, ctx) {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw Error('Дождитесь завершения ответа.');
      await refresh();
      ctx.ui.setStatus(command, 'ok');
    },
  });
  // A temporary proxy outage must not prevent other providers from loading
  // or unregister the command needed to retry from Settings.
  try {
    await refresh();
  } catch {
    pi.on('session_start', (_event, ctx) => ctx.ui.notify('CLIProxyAPI недоступен. Обновите модели в настройках.', 'warning'));
  }
}
