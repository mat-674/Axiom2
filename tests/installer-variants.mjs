// Exercise the rendered NSIS payload even on a developer PC with Axiom2
// installed. Only run our own rebuilt harness, never the product installer.
// Registration goes to a private INI. Suppress WebView bootstrap and shortcuts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const rendered = resolve('src-tauri/target/release/nsis/x64');
const original = readFileSync(join(rendered, 'installer.nsi'), 'utf8');
const tools = join(process.env.LOCALAPPDATA, 'tauri');
const nsis =
  process.env.MAKENSIS ||
  join(
    tools,
    readdirSync(tools).find((x) => /^NSIS-\d/.test(x)),
    'makensis.exe',
  );
mkdirSync('.tmp', { recursive: true });
const root = mkdtempSync(resolve('.tmp/nsis-variants-'));
const dir = join(root, 'Копия с пробелами');
const ini = join(root, 'registrations.ini');
const testExe = join(root, 'payload.exe');
const db = `"${ini}" "test"`;
try {
  // GetPrivateProfileString strips a surrounding pair of quotes. Restore
  // the exact registry representation that ValidateTarget expects.
  writeFileSync(ini, '\ufeff', 'utf16le');
  const script = original
    .replace('SetCompressor /SOLID lzma', 'SetCompress off')
    .replace('!include shell.nsh', `!addincludedir "${rendered}"\n!include shell.nsh`)
    .replace('!include webview2.nsh', '')
    .replace('OutFile "nsis-output.exe"', `OutFile "${testExe}"`)
    .replace(/  \$\{IfNot\} \$\{FileExists\} "\$SMPROGRAMS[\s\S]*?SectionEnd/, 'SectionEnd')
    .replace(/!macro RemoveShortcut[\s\S]*?!macroend/, '')
    .replace(/!insertmacro RemoveShortcut .*/g, '')
    .replace(/ReadRegStr (\$\w+) HKLM "\$\{UNINSTKEY\}" .*/g, 'StrCpy $1 ""')
    .replace(/ReadRegStr (\$\w+) (HKCU|SHCTX) "\$\{UNINSTKEY\}"/g, `ReadINIStr $1 ${db}`)
    .replace(/ReadINIStr \$0 .* "UninstallString"/g, `$&\n  StrCmp $0 "" +2\n  StrCpy $0 '"$0"'`)
    .replace(/WriteReg(?:Str|DWORD) SHCTX "\$\{UNINSTKEY\}"/g, `WriteINIStr ${db}`)
    .replace('DeleteRegKey SHCTX "${UNINSTKEY}"', `DeleteINISec ${db}`);
  assert.doesNotMatch(
    script,
    /\b(?:WriteReg\w*|DeleteReg\w*|CreateShortcut|RemoveShortcut)\b|\$SMPROGRAMS|\$DESKTOP|!include webview2/iu,
  );
  assert.match(script, /ReadINIStr \$ClientOnly/);
  assert.match(script, /WriteINIStr .* "ClientOnly"/);
  assert.ok(!existsSync(testExe));
  const source = join(root, 'payload.nsi');
  writeFileSync(source, script);
  execFileSync(nsis, ['/V1', `/DADDITIONALPLUGINSPATH=${join(tools, 'NSIS-plugins')}`, source], {
    cwd: root,
    timeout: 60000,
  });
  const pi = join(dir, 'pi/pi.exe'),
    app = join(dir, 'axiom2.exe'),
    side = join(dir, 'axiom-link.exe');
  const args = { cwd: root, windowsVerbatimArguments: true, timeout: 30000 };
  function install(withPi, ...flags) {
    execFileSync(testExe, ['/S', ...flags, '/D=' + dir], args);
    assert.ok(existsSync(app) && existsSync(side) && existsSync(join(dir, 'link-licenses.txt')));
    for (const archive of ['ironwood.zip', 'phony.zip', 'yggdrasil-go.zip']) {
      const file = join('link-sources', archive);
      assert.ok(readFileSync(join(dir, file)).equals(readFileSync(resolve('src-tauri/runtime', file))));
    }
    assert.equal(existsSync(pi), withPi);
    assert.equal(existsSync(join(dir, 'pi/README.md')), withPi);
    assert.ok(readFileSync(side).equals(readFileSync(resolve('src-tauri/runtime/axiom-link.exe'))));
    for (const name of ['cli-proxy-api.exe', 'cliproxy-licenses.txt'])
      assert.ok(readFileSync(join(dir, name)).equals(readFileSync(resolve('src-tauri/runtime', name))));
    assert.ok(readFileSync(app).equals(readFileSync(resolve('src-tauri/target/release/axiom2.exe'))));
  }
  async function uninstall() {
    const sentinel = join(dir, 'unrelated.txt');
    writeFileSync(sentinel, 'keep');
    execFileSync(join(dir, 'uninstall.exe'), ['/S'], args);
    for (let i = 0; i < 100 && existsSync(join(dir, 'uninstall.exe')); i++) await wait(100);
    for (const f of [
      app,
      side,
      pi,
      join(dir, 'cli-proxy-api.exe'),
      join(dir, 'cliproxy-licenses.txt'),
      join(dir, 'link-sources'),
      join(dir, 'uninstall.exe'),
    ])
      assert.ok(!existsSync(f), f);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
    rmSync(sentinel);
  }
  install(false, '/ClientOnly');
  assert.ok(!existsSync(join(dir, 'pi')));
  // Neither a new install nor an update can silently reassign the registration.
  const other = join(root, 'Другая папка');
  for (const flags of [[], ['/Repair']]) {
    assert.throws(() => execFileSync(testExe, ['/S', ...flags, '/D=' + other], args), { status: 11 });
    assert.ok(!existsSync(other));
    assert.ok(readFileSync(ini, 'utf16le').includes(`InstallLocation="${dir}"`));
  }
  // Same-version development upgrades take the repair path. Both old
  // executables must actually be replaced, not just missing files restored.
  writeFileSync(app, 'previous build');
  writeFileSync(side, 'previous link');
  install(false, '/Repair');
  install(true, '/Repair', '/WithPi');
  rmSync(pi);
  install(true, '/Repair');
  install(false, '/Repair', '/ClientOnly');
  await uninstall();
  install(true);
  await uninstall();
  console.log(
    'OK · isolated NSIS payload · client, repair, add/remove Pi, default install, uninstall, unrelated file',
  );
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
