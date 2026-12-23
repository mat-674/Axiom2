import { cpSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const builds = {
  windows: [`src-tauri/target/release/bundle/nsis/Axiom2_${version}_x64-setup.exe`, 'Axiom2-Setup.exe'],
  android: [
    'src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk',
    'Axiom2-Android-debug.apk',
  ],
};
const platform = process.argv[2];
if (!Object.hasOwn(builds, platform)) throw Error('Expected windows or android');
const [source, name] = builds[platform];
const directory = resolve(root, 'builds');
const target = resolve(directory, name);
const temp = `${target}.${process.pid}.tmp`;
mkdirSync(directory, { recursive: true });
// Keep the last good package available until the new copy is complete.
try {
  cpSync(resolve(root, source), temp, { preserveTimestamps: true });
  renameSync(temp, target);
} finally {
  rmSync(temp, { force: true });
}
console.log(`Axiom2 ${version} · ${target}`);
