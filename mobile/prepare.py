"""Prepare generated Tauri Android project. Run `pnpm tauri android init` once first."""

from pathlib import Path
import hashlib
import os
import re
import runpy
import shutil
import urllib.request
import zipfile

root = Path(__file__).resolve().parents[1]
app = root / "src-tauri/gen/android/app"
if not app.is_dir():
    raise SystemExit("Run pnpm tauri android init first")
# Incremental APK packaging can leave large holes (old initrd/native libs)
# inside the signed ZIP. Repack from scratch; keep the last good builds/ copy.
(app / "build/outputs/apk/universal/debug/app-universal-debug.apk").unlink(
    missing_ok=True
)
android = root / ".tmp/android"
jni = android / "jni/arm64-v8a"
assets = android / "assets"
source = app / "src/main"
shutil.copytree(root / ".tmp/mobile-icons/android", source / "res", dirs_exist_ok=True)
for name in ("MainActivity.kt", "ProxyService.kt"):
    shutil.copyfile(root / "mobile" / name, source / "java/dev/axiom2/desktop" / name)
manifest = source / "AndroidManifest.xml"
text = manifest.read_text(encoding="utf-8")
text = text.replace(' android:extractNativeLibs="true"', "")
if "android:allowBackup=" not in text:
    text = text.replace("<application", '<application android:allowBackup="false"', 1)
else:
    text = re.sub(r'android:allowBackup="[^"]*"', 'android:allowBackup="false"', text)
permissions = (
    "ACCESS_NETWORK_STATE",
    "CAMERA",
    "FOREGROUND_SERVICE",
    "FOREGROUND_SERVICE_SPECIAL_USE",
)
text = re.sub(
    r' *<uses-permission android:name="android.permission\.(?:'
    + "|".join(permissions)
    + r')" />\n'
    r'| *<uses-feature android:name="android.hardware.camera(?:.autofocus)?" android:required="false" />\n',
    "",
    text,
)
text = text.replace(
    "    <!-- AndroidTV support -->",
    "".join(
        f'    <uses-permission android:name="android.permission.{p}" />\n'
        for p in permissions
    )
    + '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n'
    '    <uses-feature android:name="android.hardware.camera.autofocus" android:required="false" />\n'
    "    <!-- AndroidTV support -->",
    1,
)
text = (
    text.replace(
        'android:launchMode="singleTask"',
        'android:windowSoftInputMode="adjustResize" android:launchMode="singleTask"',
    )
    if "windowSoftInputMode" not in text
    else text
)
service = """        <service android:name=".ProxyService" android:exported="false"
            android:stopWithTask="true" android:foregroundServiceType="specialUse">
            <property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
                android:value="User-enabled loopback API for the local Pi client, browser control panel and OAuth callbacks" />
        </service>
"""
text = re.sub(
    r' *<service android:name="\.ProxyService".*?</service>\n', "", text, flags=re.S
)
text = text.replace("    </application>", service + "    </application>", 1)
if text.count(service) != 1 or any(
    text.count(f'"android.permission.{p}"') != 1 for p in permissions
):
    raise ValueError("Check generated Android manifest service and permissions")
manifest.write_text(text, encoding="utf-8")
build = app / "build.gradle.kts"
text = build.read_text(encoding="utf-8")
for key, value in [("compileSdk", 36), ("targetSdk", 36), ("minSdk", 26)]:
    text = re.sub(rf"{key} = \d+", f"{key} = {value}", text)
if "jniLibs.useLegacyPackaging" not in text:
    text = text.replace(
        "android {", "android {\n    packaging { jniLibs.useLegacyPackaging = true }", 1
    )
if "axiomNative" not in text:
    text = text.replace(
        "android {",
        """android {
    val axiomNative = file("../../../../.tmp/android")
    sourceSets["main"].jniLibs.srcDir(axiomNative.resolve("jni"))
    sourceSets["main"].assets.srcDir(axiomNative.resolve("assets"))""",
        1,
    )
build.write_text(text, encoding="utf-8")

if os.environ.get('VITE_NETWORK_ONLY') == '1':
    for name in ['libqemu-system-aarch64.so', 'libslirp.so']:
        (jni / name).unlink(missing_ok=True)
    for name in ['Image', 'initrd', 'alpine-packages.txt', 'QEMU.txt', 'libslirp.txt', 'mobile-components.txt']:
        (assets / name).unlink(missing_ok=True)
    for name in ['GPL-2.0.txt', 'GPL-3.0.txt', 'LGPL-2.1.txt', 'qrcode-generator.txt']:
        shutil.copyfile(root / 'licenses' / name, assets / name)
    shutil.copyfile(root / 'LICENSE', assets / 'Axiom2-LICENSE.txt')
    raise SystemExit(0)

# Only the two unmodified native executables/libraries, not the Android application.
# For redistribution include corresponding source and licence notices (see docs/devices.md).
apk = Path(
    os.environ.get("PODROID_APK", root / ".tmp/tooling/Podroid-v1.3.0-release.apk")
)
if not apk.exists():
    apk.parent.mkdir(parents=True, exist_ok=True)
    with (
        urllib.request.urlopen(
            "https://github.com/ExTV/Podroid/releases/download/v1.3.0/Podroid-v1.3.0-release.apk",
            timeout=180,
        ) as src,
        apk.open("wb") as dst,
    ):
        shutil.copyfileobj(src, dst)
with apk.open("rb") as src:
    if (
        hashlib.file_digest(src, "sha256").hexdigest()
        != "705d7f400e32d8e0b0f49b52c97dc25cd20bc8719bcecc1d24eb070b4456d6a3"
    ):
        raise ValueError("Podroid release checksum mismatch")
with zipfile.ZipFile(apk) as archive:
    for name in ["libqemu-system-aarch64.so", "libslirp.so"]:
        (jni / name).write_bytes(archive.read("lib/arm64-v8a/" + name))
runpy.run_path(str(root / "mobile/image.py"))
for name in ["Image", "initrd", "alpine-packages.txt"]:
    shutil.copyfile(root / ".tmp/alpine" / name, assets / name)
for file in (root / "licenses").glob("*.txt"):
    shutil.copyfile(file, assets / file.name)
shutil.copyfile(root / "LICENSE", assets / "Axiom2-LICENSE.txt")
shutil.copyfile(root / "src-tauri/PI-LICENSE.txt", assets / "Pi-LICENSE.txt")
