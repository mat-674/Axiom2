import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('release signer binds repository, version, Windows installer size and digest', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'axiom-release-'));
  try {
    const dir = join(cwd, 'src-tauri/target/release/bundle/nsis');
    mkdirSync(dir, { recursive: true });
    for (const path of ['package.json', 'src-tauri/tauri.conf.json'])
      writeFileSync(join(cwd, path), JSON.stringify({ version: '1.2.3' }));
    writeFileSync(join(cwd, 'src-tauri/Cargo.toml'), '[package]\nversion = "1.2.3"\n');
    const name = 'Axiom2_1.2.3_x64-setup.exe';
    const data = Buffer.from('test fixture');
    writeFileSync(join(dir, name), data);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const env = {
      ...process.env,
      AXIOM2_UPDATE_REPO: 'test/app',
      GITHUB_REF_NAME: 'v1.2.3',
      AXIOM2_UPDATE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      AXIOM2_UPDATE_PUBLIC_KEY: Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString(
        'base64',
      ),
    };
    const sign = () =>
      execFileSync(process.execPath, [resolve('scripts/release.mjs'), 'sign'], { env, cwd, stdio: 'pipe' });
    sign();
    const url = `https://github.com/test/app/releases/download/v1.2.3/${name}`;
    const digest = createHash('sha256').update(data).digest('hex');
    const payload = Buffer.from(`${url}\n${data.length}\n${digest}\n`);
    const signature = readFileSync(join(dir, name + '.sig'));
    assert.ok(verify(null, payload, publicKey, signature));
    const metadata = JSON.parse(readFileSync(join(dir, 'Axiom2-update.json'), 'utf8'));
    assert.deepEqual(metadata, {
      tag_name: 'v1.2.3',
      draft: false,
      prerelease: false,
      assets: [
        { name, size: data.length, browser_download_url: url, state: 'uploaded', digest: `sha256:${digest}` },
        {
          name: `${name}.sig`,
          size: signature.length,
          browser_download_url: `${url}.sig`,
          state: 'uploaded',
        },
      ],
    });
    env.GITHUB_REF_NAME = 'v1.2.4';
    assert.throws(sign, /stable vX.Y.Z/);
    env.GITHUB_REF_NAME = 'v1.2.3';
    const pem = env.AXIOM2_UPDATE_PRIVATE_KEY;
    env.AXIOM2_UPDATE_PRIVATE_KEY = '';
    assert.throws(sign, /Missing AXIOM2_UPDATE_PRIVATE_KEY/);
    env.AXIOM2_UPDATE_PRIVATE_KEY = 'not-a-real-secret';
    assert.throws(sign, (error: Error) => {
      assert.match(error.message, /Invalid AXIOM2_UPDATE_PRIVATE_KEY/);
      assert.doesNotMatch(error.message, /not-a-real-secret/);
      return true;
    });
    env.AXIOM2_UPDATE_PRIVATE_KEY = pem.replaceAll('\n', '\\n');
    sign();
    assert.deepEqual(readFileSync(join(dir, name + '.sig')), signature);
    env.AXIOM2_UPDATE_PUBLIC_KEY = Buffer.alloc(32).toString('base64');
    assert.throws(sign, /does not match/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
