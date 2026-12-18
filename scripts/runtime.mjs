// Assemble a verified, complete Pi distribution; never replace the system installation.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const version = '1.10.0';
const sha256 = 'ebfb395df6253aebf410f1efb27c8bc763d126b525f6a6b0adef6b952e5761cb';
const base = fileURLToPath(new URL('../src-tauri/runtime/', import.meta.url));
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Standalone: Windows x64 only');
mkdirSync(base, { recursive: true });
const tmp = mkdtempSync(join(base, 'download-'));
const zip = resolve(base, `pi-${version}.zip`);
const verify = (path) => createHash('sha256').update(readFileSync(path)).digest('hex') === sha256;
try {
  if (!existsSync(zip) || !verify(zip)) {
    const part = join(tmp, 'pi.zip');
    execFileSync(
      'curl.exe',
      [
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '-fsSL',
        '--retry',
        '2',
        '-o',
        part,
        `https://github.com/earendil-works/pi/releases/download/v${version}/pi-windows-x64.zip`,
      ],
      { stdio: 'inherit' },
    );
    if (!verify(part)) throw Error('Pi checksum mismatch');
    renameSync(part, zip);
  }
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', tmp]);
  const installed = JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8'));
  if (installed.version !== version) throw Error(`Unexpected release: ${installed.version}`);
  const probe = mkdtempSync(join(base, 'probe-'));
  let output;
  try {
    output = execFileSync(join(tmp, 'pi.exe'), ['--version'], {
      cwd: probe,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: probe,
        PI_OFFLINE: '1',
        PI_MANAGED_INSTALL_ROOT: '',
        PI_PACKAGE_DIR: '',
      },
      encoding: 'utf8',
    }).trim();
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  if (output !== version) throw Error(`Unexpected Pi: ${output}`);
  const dest = join(base, 'pi');
  rmSync(dest, { recursive: true, force: true });
  renameSync(tmp, dest);
  console.log(`Pi ${version} (x64) · SHA-256 OK · ${dest}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
