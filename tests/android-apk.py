"""Verify the local ARM64 debug APK, not a Play bundle or a release signature."""

import hashlib
import json
import os
import re
import struct
import subprocess
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
apk = (
    root
    / "src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk"
)
assets = root / ".tmp/android/assets"
abi = "arm64-v8a"
sdk = Path(os.environ["ANDROID_HOME"]) / "build-tools/36.0.0"
aapt = sdk / ("aapt.exe" if os.name == "nt" else "aapt")


def check(ok, label):
    if not ok:
        raise ValueError(f"Android APK check failed: {label}")


def dump(*args):
    return subprocess.check_output(
        [aapt, "dump", *args], encoding="utf-8", errors="replace"
    )


def check_elf(data, name):
    # ELF64 little-endian: ET_DYN (shared object or PIE), EM_AARCH64.
    check(
        data[:6] == b"\x7fELF\x02\x01"
        and struct.unpack_from("<HH", data, 16) == (3, 183),
        name,
    )
    entry, offset = struct.unpack_from("<QQ", data, 24)
    size, count = struct.unpack_from("<HH", data, 54)
    loads = []
    for i in range(count):
        kind, _, pos, addr, _, _, _, align = struct.unpack_from(
            "<IIQQQQQQ", data, offset + i * size
        )
        if kind == 1:  # PT_LOAD
            loads.append(align >= 16384 and pos % 16384 == addr % 16384)
    check(loads and all(loads), f"{name}: 16 KiB pages")
    if name in ("libaxiomlink.so", "libcliproxy.so", "libqemu-system-aarch64.so"):
        check(entry != 0, f"{name}: executable entry point")


def main():
    subprocess.run(
        ["java", "-jar", sdk / "lib/apksigner.jar", "verify", "--verbose", apk],
        check=True,
    )
    version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    code = json.loads(
        (root / "src-tauri/tauri.android.conf.json").read_text(encoding="utf-8")
    )["bundle"]["android"]["versionCode"]
    badging = dump("badging", apk)
    for label in [
        "package: name='dev.axiom2.desktop'",
        f"versionName='{version}'",
        f"versionCode='{code}'",
        "sdkVersion:'26'",
        "targetSdkVersion:'36'",
        "application-debuggable",
        "android.permission.INTERNET",
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.CAMERA",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
    ]:
        check(label in badging, label)
    manifest = dump("xmltree", apk, "AndroidManifest.xml")
    service = next(
        (
            s
            for s in manifest.split("E: service ")[1:]
            if 'ProxyService"' in s.split("E: ")[0]
        ),
        "",
    )
    check(
        "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" in service,
        "proxy service subtype",
    )
    for attr, value in [
        ("exported", "0x0"),
        ("stopWithTask", "0xffffffff"),
        ("foregroundServiceType", "0x40000000"),
    ]:
        check(
            re.search(
                rf"android:{attr}\([^)]+\)=\(type [^)]+\){value}\s*$",
                service.split("E: ")[0],
                re.M,
            ),
            f"proxy service: {attr}",
        )
    for attr, value in [
        ("allowBackup", "0x0"),
        ("extractNativeLibs", "0xffffffff"),
        ("windowSoftInputMode", "0x10"),
    ]:
        check(
            re.search(
                rf"android:{attr}\([^)]+\)=\(type [^)]+\){value}\s*$",
                manifest,
                re.M,
            ),
            attr,
        )
    with zipfile.ZipFile(apk) as archive:
        names = archive.namelist()
        check(
            len(names) == len(set(names)) and archive.testzip() is None, "ZIP integrity"
        )
        activity = next(
            (
                dex
                for name in names
                if name.endswith(".dex")
                and b"setAppPaths" in (dex := archive.read(name))
            ),
            b"",
        )
        for marker in (
            b"Ldev/axiom2/desktop/MainActivity;",
            b"getWindowVisibleDisplayFrame",
            b"getRootWindowInsets",
            b"axiom-viewport",
            b"setContentView",
            b"setProxyService",
            b"Ldev/axiom2/desktop/ProxyService;",
        ):
            check(marker in activity, f"MainActivity: {marker!r}")
        private = {"auth.json", "devices.json", "models.json", "disk.raw", ".env"}
        for path in names:
            check(
                Path(path).name.lower() not in private
                and not path.lower().endswith((".keystore", ".jks", ".pem", ".key")),
                path,
            )
        libraries = {
            f"lib/{abi}/{name}": root / ".tmp/android/jni" / abi / name
            for name in [
                "libaxiomlink.so",
                "libcliproxy.so",
                "libqemu-system-aarch64.so",
                "libslirp.so",
            ]
        }
        libraries[f"lib/{abi}/libaxiom2_lib.so"] = (
            root / "src-tauri/target/aarch64-linux-android/debug/libaxiom2_lib.so"
        )
        check(
            {p for p in names if p.startswith("lib/") and p.endswith(".so")}
            == libraries.keys(),
            "native library set",
        )
        for path, source in libraries.items():
            data = archive.read(path)
            check_elf(data, source.name)
            check(data == source.read_bytes(), path)
            if source.name == "libaxiom2_lib.so":
                index = (root / "dist/index.html").read_text(encoding="utf-8")
                entry = re.search(r"/assets/(index-[\w-]+\.js)", index)
                check(entry and entry[1].encode() in data, "embedded current frontend")
                check(
                    b"Java_dev_axiom2_desktop_MainActivity_setAppPaths" in data,
                    "JNI app paths",
                )
        for file in [
            "Image",
            "initrd",
            "alpine-packages.txt",
            "Axiom2-LICENSE.txt",
            "Pi-LICENSE.txt",
            "link-licenses.txt",
            "cliproxy-licenses.txt",
            *(p.name for p in (root / "licenses").glob("*.txt")),
            *(f"link-sources/{n}.zip" for n in ("ironwood", "phony", "yggdrasil-go")),
        ]:
            check(archive.read("assets/" + file) == (assets / file).read_bytes(), file)
    with apk.open("rb") as f:
        print(
            "OK · ARM64 debug APK · SHA-256",
            hashlib.file_digest(f, "sha256").hexdigest(),
        )


if __name__ == "__main__":
    main()
