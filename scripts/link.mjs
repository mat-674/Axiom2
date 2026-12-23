import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildProxy } from './cliproxy.mjs';

const android = process.argv.includes('--android');
const base = resolve(android ? '.tmp/android' : 'src-tauri/runtime');
const target = android ? join(base, 'jni/arm64-v8a') : base;
const notices = android ? join(base, 'assets') : base;
for (const dir of [target, notices]) mkdirSync(dir, { recursive: true });
const env = {
  ...process.env,
  GOOS: android ? 'android' : 'windows',
  GOARCH: android ? 'arm64' : 'amd64',
  CGO_ENABLED: android ? '1' : '0',
};
if (android) {
  // Use bionic DNS + android_get_device_api_level (anet needs the latter on Android 11+).
  const ndk = process.env.NDK_HOME || process.env.ANDROID_NDK_HOME;
  if (!ndk) throw Error('Set NDK_HOME');
  const host = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[process.platform];
  env.CC = join(
    ndk,
    `toolchains/llvm/prebuilt/${host}-x86_64/bin/aarch64-linux-android26-clang${host === 'windows' ? '.cmd' : ''}`,
  );
}
const go = (...args) => execFileSync('go', args, { cwd: 'link', encoding: 'utf8', env });
// yggdrasil-go's Android-only anet shim uses net.zoneCache (go:linkname).
const flags =
  '-s -w' + (android ? ' -checklinkname=0 -extldflags=-Wl,-z,max-page-size=16384' : ' -H=windowsgui');
const exe = join(target, android ? 'libaxiomlink.so' : 'axiom-link.exe');
const goroot = go('env', 'GOROOT').trim();
const buildOptions = [];
if (android) {
  // The Android 15 emulator's ARM native bridge supplies an unversioned
  // vDSO. Go 1.26.12 dereferences a nil verdef in runtime.vdsoFindVersion
  // before main. Fall back to the runtime's normal syscall path only if that
  // table is absent. Never edit GOROOT, the host or the Alpine guest build.
  const original = join(goroot, 'src/runtime/vdso_linux.go');
  const source = readFileSync(original, 'utf8');
  const check = /if info\.verdef == nil \{\r?\n\s*info\.versym = nil\r?\n\s*\}/;
  if (check.test(source) && source.includes('def := info.verdef')) {
    const patched = join(base, 'vdso_android.go');
    const overlay = join(base, 'go-overlay.json');
    writeFileSync(patched, source.replace(check, 'if info.verdef == nil { return }'));
    writeFileSync(overlay, JSON.stringify({ Replace: { [original]: patched } }));
    buildOptions.push(`-overlay=${overlay}`);
  }
}
go('build', ...buildOptions, '-mod=readonly', '-trimpath', `-ldflags=${flags}`, '-o', exe, '.');
buildProxy({ android, target, notices, env, goroot, buildOptions });
const modules = go(
  'list',
  '-deps',
  '-f',
  '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}} {{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}',
  '.',
)
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);
// The Alpine bridge is a separate linux/arm64 binary built by mobile/image.py.
if (android)
  modules.push(
    execFileSync(
      'go',
      [
        'list',
        '-mod=readonly',
        '-f',
        '{{.Module.Path}} {{.Module.Version}} {{.Module.Dir}}',
        'github.com/creack/pty',
      ],
      { cwd: 'link', encoding: 'utf8', env: { ...env, GOOS: 'linux', CGO_ENABLED: '0' } },
    ).trim(),
  );
const licenses = [
  'Axiom Link · Go modules are unmodified. The accompanying link-sources directory includes the Go module source archives for Ironwood, Phony and Yggdrasil. Other sources: https://proxy.golang.org/ (listed modules and versions); see link/go.mod and link/go.sum.',
  readFileSync(join(goroot, 'LICENSE'), 'utf8'),
  readFileSync(join(goroot, 'PATENTS'), 'utf8'),
  ...(buildOptions.length
    ? ['Android Link: Go runtime/vdso_linux.go skips vDSO if verdef is absent (see scripts/link.mjs).']
    : []),
  // LGPLv3 (yggdrasil-go, with a linking exception) incorporates GPLv3.
  readFileSync('licenses/GPL-3.0.txt', 'utf8'),
  // qrcode-generator ships only a license header, so Vite's notice is empty.
  readFileSync('licenses/qrcode-generator.txt', 'utf8'),
];
for (const spec of [...new Set(modules)].sort()) {
  const [name, version, ...dir] = spec.split(' ');
  const file = ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'LICENSE-MIT', 'COPYING']
    .map((f) => join(dir.join(' '), f))
    .find(existsSync);
  if (!file) throw Error(`Missing license: ${name}`);
  licenses.push(`${name} ${version}\n${readFileSync(file, 'utf8')}`);
  if (name === 'github.com/Arceliar/ironwood') {
    const path = 'encrypted/internal/e2c/LICENSE';
    licenses.push(`${name}/${path}\n${readFileSync(join(dir.join(' '), path), 'utf8')}`);
  }
  const extra = join(dir.join(' '), 'LICENSES');
  if (existsSync(extra))
    for (const entry of readdirSync(extra).sort()) {
      if (entry.endsWith('.txt'))
        licenses.push(`${name} ${entry}\n${readFileSync(join(extra, entry), 'utf8')}`);
    }
}
// Bundle the exact upstream archives, not just links to moving branches.
// Use stable destination names so an upgrade does not leave old files behind.
const sources = join(notices, 'link-sources');
mkdirSync(sources, { recursive: true });
for (const name of [
  'github.com/Arceliar/ironwood',
  'github.com/Arceliar/phony',
  'github.com/yggdrasil-network/yggdrasil-go',
]) {
  const { Version, Zip, Sum } = JSON.parse(go('mod', 'download', '-json', name));
  if (!Zip || !Sum || !modules.some((m) => m.startsWith(`${name} ${Version} `)))
    throw Error(`Missing build sources: ${name}`);
  const file = `${name.split('/').pop()}.zip`;
  copyFileSync(Zip, join(sources, file));
  licenses.push(`link-sources/${file} · ${name} ${Version} · ${Sum}`);
}
writeFileSync(join(notices, 'link-licenses.txt'), licenses.join('\n\n'));
if (!android)
  for (const kind of ['debug', 'release']) {
    const dir = resolve(`src-tauri/target/${kind}`);
    mkdirSync(join(dir, 'link-sources'), { recursive: true });
    for (const file of readdirSync(sources))
      copyFileSync(join(sources, file), join(dir, 'link-sources', file));
    for (const name of ['axiom-link.exe', 'link-licenses.txt'])
      copyFileSync(join(base, name), join(dir, name));
  }
console.log(`Axiom Link · ${exe}`);
