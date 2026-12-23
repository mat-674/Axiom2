// Sign a Windows installer for the channel compiled into Axiom2. No third-party dependencies.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const publicValue = (key) => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url').toString('base64');
function signingKey(pem) {
  if (!pem?.trim())
    throw Error(
      'Missing AXIOM2_UPDATE_PRIVATE_KEY: set the environment secret in GitHub → Environments → release',
    );
  try {
    return createPrivateKey(pem.trim().replace(/(?:\\r)?\\n/g, '\n'));
  } catch {
    throw Error(
      'Invalid AXIOM2_UPDATE_PRIVATE_KEY: expected the complete Ed25519 PEM including BEGIN/END PRIVATE KEY',
    );
  }
}

const action = process.argv[2];
if (action === 'keygen') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const path = join(homedir(), '.axiom2-release.pem');
  writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
  console.log(`Private key saved outside the repository: ${path}`);
  console.log(`AXIOM2_UPDATE_PUBLIC_KEY=${publicValue(publicKey)}`);
} else {
  const { AXIOM2_UPDATE_REPO: repo, AXIOM2_UPDATE_PUBLIC_KEY: key, GITHUB_REF_NAME: tag } = process.env;
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const tauri = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  const cargo = readFileSync('src-tauri/Cargo.toml', 'utf8').match(/^version = "([^"]+)"/m)?.[1];
  if (
    !/^v\d+\.\d+\.\d+$/.test(tag) ||
    tag !== `v${version}` ||
    tauri.version !== version ||
    cargo !== version
  )
    throw Error('Expected a stable vX.Y.Z tag matching package.json, tauri.conf.json and Cargo.toml');
  if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repo ?? '') || !/^[a-z0-9+/]{43}=$/i.test(key ?? ''))
    throw Error('Missing or invalid AXIOM2_UPDATE_REPO / AXIOM2_UPDATE_PUBLIC_KEY');
  if (action === 'sign') {
    const privateKey = signingKey(process.env.AXIOM2_UPDATE_PRIVATE_KEY);
    if (privateKey.asymmetricKeyType !== 'ed25519' || publicValue(createPublicKey(privateKey)) !== key)
      throw Error('Signing key does not match the public key');
    const name = `Axiom2_${version}_x64-setup.exe`;
    const directory = 'src-tauri/target/release/bundle/nsis';
    const path = join(directory, name);
    const bytes = readFileSync(path);
    if (!bytes.length || bytes.length > 200 * 1024 * 1024) throw Error('Unexpected installer size');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    const payload = Buffer.from(`${url}\n${bytes.length}\n${digest}\n`);
    const signature = sign(null, payload, privateKey);
    writeFileSync(`${path}.sig`, signature);
    // Same fields as releases/latest, served by GitHub's download CDN without a REST API quota.
    const asset = (name, size, browser_download_url) => ({
      name,
      size,
      browser_download_url,
      state: 'uploaded',
    });
    const metadata = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      assets: [
        { ...asset(name, bytes.length, url), digest: `sha256:${digest}` },
        asset(`${name}.sig`, signature.length, `${url}.sig`),
      ],
    };
    writeFileSync(join(directory, 'Axiom2-update.json'), JSON.stringify(metadata));
    console.log(`${name} SHA-256: ${digest}`);
  } else if (action !== 'check') throw Error('Expected keygen, check or sign');
}
