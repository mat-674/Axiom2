// Build a standalone CLIProxyAPI sidecar, not a library in Axiom's process.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const version = '8.1.35';
const sha256 = '981de41109ee904dff880567872e53b27809406b5c07db23d1058aa10302f838';
const source = `https://codeload.github.com/router-for-me/CLIProxyAPI/zip/refs/tags/v${version}`;
const cache = resolve('.tmp');
const archive = join(cache, `CLIProxyAPI-${version}.zip`);
const verified = () =>
  existsSync(archive) && createHash('sha256').update(readFileSync(archive)).digest('hex') === sha256;

// Bundle a reviewed version, not a mutable remote page with access to local credentials.
const panelVersion = '1.29.9';
const panelRepo = 'router-for-me/Cli-Proxy-API-Management-Center';
function panelAsset(ext, url, hash) {
  const path = join(cache, `management-${panelVersion}.${ext}`);
  if (!existsSync(path))
    execFileSync('curl', [
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '-fsSL',
      '--retry',
      '2',
      '-o',
      path,
      url,
    ]);
  const data = readFileSync(path);
  if (createHash('sha256').update(data).digest('hex') !== hash)
    throw Error(`Panel checksum mismatch: ${ext}`);
  return data.toString('utf8');
}
function bundlePanel(cwd) {
  const html = panelAsset(
    'html',
    `https://github.com/${panelRepo}/releases/download/v${panelVersion}/management.html`,
    '63930daf9177d0796772922d5192db6db75cada7b6415b529a4a21c0fb5e675a',
  );
  const license = panelAsset(
    'license',
    `https://raw.githubusercontent.com/${panelRepo}/v${panelVersion}/LICENSE`,
    '48fc0d19e5d0918e7e2a7df2deed33b167d9aad1aebb07891a32a8e6f71f80ee',
  );
  // Capture the fragment before the hash router starts. Mount only *after*
  // the normal login (including GET /config), not from the login form's effect.
  const tag = '<script type="module" crossorigin>';
  const mount = '(0,b.createRoot)(document.getElementById(`root`)).render(';
  if ([tag, mount, 'Oh.getState().hasRestorableSession()'].some((s) => html.split(s).length !== 2))
    throw Error('Check panel login adapter');
  const page = html
    .replace(
      tag,
      tag +
        `
      let axiomTicket = /^#axiom=([a-f0-9]{64})$/.exec(location.hash)?.[1];
      if (axiomTicket) history.replaceState(null, '', location.pathname);
    `,
    )
    .replace(
      mount,
      `
      async function axiomLogin() {
        const root = document.getElementById('root');
        const reopen = 'Откройте панель заново из Axiom2.';
        if (!axiomTicket) {
          root.textContent = reopen;
          return false;
        }
        root.textContent = 'Вход в CLIProxyAPI…';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const result = await fetch('/axiom/exchange', {
            method: 'POST', headers: {'X-Axiom-Ticket': axiomTicket},
            redirect: 'error', signal: controller.signal,
          });
          if (!result.ok) {
            root.textContent = 'Ссылка для входа недействительна. ' + reopen;
            return false;
          }
          const { key } = await result.json();
          await Oh.getState().login({apiBase: location.origin, managementKey: key, rememberPassword: false});
          return true;
        } catch {
          root.textContent = 'Не удалось подключиться к CLIProxyAPI. ' + reopen;
          return false;
        } finally {
          clearTimeout(timer);
          axiomTicket = null;
        }
      }
      if (await axiomLogin()) ${mount}`,
    );
  const api = join(cwd, 'internal/api');
  writeFileSync(join(api, 'axiom-management.html'), page);
  copyFileSync(resolve('scripts/cliproxy-panel.go'), join(api, 'axiom_panel.go'));
  return `Management Center v${panelVersion} · https://github.com/${panelRepo}/tree/v${panelVersion}\n${license}`;
}

export function buildProxy({ android, target, notices, env, goroot, buildOptions }) {
  mkdirSync(cache, { recursive: true });
  if (!verified()) {
    execFileSync(
      'curl',
      ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '2', '-o', archive, source],
      { stdio: 'inherit' },
    );
    if (!verified()) throw Error('CLIProxyAPI source checksum mismatch');
  }
  const tmp = mkdtempSync(join(cache, 'proxy-build-'));
  try {
    if (process.platform === 'win32')
      execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', tmp]);
    else execFileSync('unzip', ['-q', archive, '-d', tmp]);
    const cwd = join(tmp, `CLIProxyAPI-${version}`);
    const go = (...args) =>
      execFileSync('go', args, {
        cwd,
        env: { ...env, GOWORK: 'off' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
      });
    // Never edit the original source or module cache. Upstream's OAuth
    // forwarder binds *all* interfaces even with server.host=127.0.0.1.
    const overlay = buildOptions.length
      ? JSON.parse(readFileSync(buildOptions[0].slice('-overlay='.length), 'utf8'))
      : { Replace: {} };
    function patch(file, before, after) {
      const original = join(cwd, file);
      const text = readFileSync(original, 'utf8');
      if (text.split(before).length !== 2) throw Error(`Check CLIProxyAPI adapter: ${file}`);
      const patched = join(tmp, file.replaceAll('/', '_'));
      writeFileSync(patched, text.replace(before, after));
      overlay.Replace[original] = patched;
    }
    const panelLicense = bundlePanel(cwd);
    if (android) {
      const codex = 'internal/auth/codex';
      copyFileSync(resolve('scripts/cliproxy-dns.go'), join(cwd, codex, 'axiom_dns.go'));
      patch(
        `${codex}/openai_auth.go`,
        'util.SetProxy(&sdkCfg, &http.Client{})',
        'axiomCodexClient(util.SetProxy(&sdkCfg, &http.Client{}))',
      );
    }
    patch(
      'internal/api/server_routes.go',
      's.engine.GET("/management.html", s.serveManagementControlPanel)',
      's.axiomPanelRoutes()',
    );
    patch('internal/api/handlers/management/auth_files_oauth_callback.go', '"0.0.0.0:%d"', '"127.0.0.1:%d"');
    // Announce only a successfully bound listener, not a log message from
    // before Listen. Never probe a port occupied by another application.
    patch(
      'internal/api/server.go',
      'listener, errListen := net.Listen("tcp", addr)',
      'listener, errListen := net.Listen("tcp4", addr)\n\tif errListen == nil { fmt.Println("AXIOM_LISTEN", listener.Addr()) }',
    );
    patch(
      'cmd/server/main.go',
      'os.Exit(run())',
      'go func() { _, _ = io.Copy(io.Discard, os.Stdin); os.Exit(0) }()\n\tos.Exit(run())',
    );
    const path = join(tmp, 'overlay.json');
    writeFileSync(path, JSON.stringify(overlay));
    const flags =
      `-s -w -X main.Version=${version} -X main.Commit=fb3ba1e15` +
      (android ? ' -checklinkname=0 -extldflags=-Wl,-z,max-page-size=16384' : '');
    const name = android ? 'libcliproxy.so' : 'cli-proxy-api.exe';
    const exe = join(target, name);
    const opts = [`-overlay=${path}`, '-mod=readonly'];
    go('build', ...opts, '-buildvcs=false', '-trimpath', `-ldflags=${flags}`, '-o', exe, './cmd/server');
    const modules = go(
      'list',
      ...opts,
      '-deps',
      '-f',
      '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}} {{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}',
      './cmd/server',
    );
    const credits = [
      `CLIProxyAPI ${version} · ${source} · SHA-256 ${sha256}`,
      'Axiom2 adapter (scripts/cliproxy.mjs): pinned local panel with one-time login, loopback OAuth, IPv4 readiness event, exit on stdin EOF. Android retries Codex DNS dial failures and uses the same Go runtime overlay as Axiom Link, if applicable.',
      panelLicense,
      readFileSync(join(cwd, 'LICENSE'), 'utf8'),
      readFileSync(join(goroot, 'LICENSE'), 'utf8'),
      readFileSync(join(goroot, 'PATENTS'), 'utf8'),
    ];
    for (const line of [...new Set(modules.trim().split(/\r?\n/))].sort()) {
      if (!line) continue;
      const [mod, ver, ...parts] = line.split(' ');
      const dir = parts.join(' ');
      const files = readdirSync(dir).filter((f) =>
        /^(licen[cs]e|copying|notice|patents)(\.(md|txt))?$/i.test(f),
      );
      if (mod === 'github.com/mattn/go-localereader') files.push('README.md');
      if (!files.length) throw Error(`Missing CLIProxyAPI license: ${mod}`);
      credits.push(`${mod} ${ver}`, ...files.map((f) => readFileSync(join(dir, f), 'utf8')));
    }
    const license = 'cliproxy-licenses.txt';
    writeFileSync(join(notices, license), credits.join('\n\n'));
    if (!android)
      for (const profile of ['debug', 'release']) {
        const dir = resolve(`src-tauri/target/${profile}`);
        mkdirSync(dir, { recursive: true });
        for (const file of [name, license]) copyFileSync(join(target, file), join(dir, file));
      }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
