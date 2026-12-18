// Check the rendered NSIS, not just the Handlebars source. A single backslash before
// a template variable escapes it and used to produce an invalid key at the HKLM root.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const path = resolve(process.argv[2] ?? 'src-tauri/target/release/nsis/x64/installer.nsi');
const script = readFileSync(path, 'utf8');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
for (const line of script.split(/\r?\n/)) {
  if (line.includes('{{')) throw Error(`Unexpanded NSIS template: ${line.trim()}`);
  if (/^\s*(?:WriteReg\w+|DeleteReg\w+)\b/i.test(line) && !line.includes('SHCTX "${UNINSTKEY}"')) {
    throw Error(`Unexpected installer registry operation: ${line.trim()}`);
  }
}
if (
  !script.includes(`!define VERSION "${version}"`) ||
  !script.includes(
    '!define UNINSTKEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCTNAME}"',
  )
) {
  throw Error('NSIS version or Windows uninstall key mismatch');
}
console.log(`OK · NSIS ${version} · rendered template and registry destinations`);
