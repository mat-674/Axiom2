"""Check the signed network-only APK before publishing it."""
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

apk = Path(sys.argv[1])
aapt = Path(os.environ['ANDROID_HOME']) / 'build-tools/36.0.0/aapt'
badging = subprocess.check_output([aapt, 'dump', 'badging', apk], text=True)
code = json.loads(Path('src-tauri/tauri.android.conf.json').read_text())['bundle']['android']['versionCode']
version = json.loads(Path('package.json').read_text())['version']
for label in ["package: name='dev.axiom2.desktop'", f"versionName='{version}'", f"versionCode='{code}'", "sdkVersion:'26'", "native-code: 'arm64-v8a'"]:
    if label not in badging:
        raise SystemExit(f'Missing: {label}')
if 'application-debuggable' in badging:
    raise SystemExit('Debug APK')
with zipfile.ZipFile(apk) as archive:
    names = set(archive.namelist())
    libraries = {'lib/arm64-v8a/' + name for name in ['libaxiom2_lib.so', 'libaxiomlink.so', 'libcliproxy.so']}
    if {name for name in names if name.startswith('lib/')} != libraries or names & {'assets/Image', 'assets/initrd'}:
        raise SystemExit('Unexpected native payload')
    for file in ['link-licenses.txt', 'cliproxy-licenses.txt', 'link-sources/ironwood.zip', 'link-sources/phony.zip', 'link-sources/yggdrasil-go.zip']:
        if not archive.getinfo('assets/' + file).file_size:
            raise SystemExit(f'Empty: {file}')
