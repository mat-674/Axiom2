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
    assert.ok(verify(null, payload, publicKey, readFileSync(join(dir, name + '.sig'))));
    env.GITHUB_REF_NAME = 'v1.2.4';
    assert.throws(sign, /stable vX.Y.Z/);
    env.GITHUB_REF_NAME = 'v1.2.3';
    env.AXIOM2_UPDATE_PUBLIC_KEY = Buffer.alloc(32).toString('base64');
    assert.throws(sign, /does not match/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
