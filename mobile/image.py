"""Build a small reproducible ARM64 kernel + Alpine initramfs, not a preconfigured user disk."""

from pathlib import Path
import gzip
import hashlib
import io
import json
import os
import subprocess
import tarfile
import urllib.parse
import urllib.request
import zlib

root = Path(__file__).resolve().parents[1]
cache = root / ".tmp/tooling"
cache.mkdir(parents=True, exist_ok=True)
image = root / ".tmp/alpine"
image.mkdir(exist_ok=True)
base = "https://dl-cdn.alpinelinux.org/alpine/v3.23/"


def fetch(name, digest, path=None):
    p = cache / name
    if not p.exists():
        data = urllib.request.urlopen(
            urllib.parse.urljoin(base, path or "main/aarch64/" + name), timeout=120
        ).read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("checksum: " + name)
        p.write_bytes(data)
    if hashlib.sha256(p.read_bytes()).hexdigest() != digest:
        raise ValueError("checksum: " + name)
    return p


alpine = fetch(
    "root.tar.gz",
    "3f1bd6811370264cc363bb991ff15ac67621b239ea6e25ff2eb22af3d0641473",
    "releases/aarch64/alpine-minirootfs-3.23.8-aarch64.tar.gz",
)
kernel = fetch(
    "linux.apk",
    "8b1d06f5c41b684a11a3886cda851a3a8edbf487cf1cad4c72cc0150333ce2f3",
    "main/aarch64/linux-virt-6.18.69-r0.apk",
)
packages = {
    "e2fsprogs-1.47.3-r0.apk": "101d03fd57d77d2b27d9c0fa0e9566c68d4a5660680b61cbede193c6c6a23bd7",
    "e2fsprogs-libs-1.47.3-r0.apk": "ae92909526785fc72515e248d2ab37ff1df08c4d1442ac4ccc40a71604e218f0",
    "libuuid-2.41.6-r1.apk": "4dd5ed2791104a0043c4f27e433200117a36421a9bcd65906ce4b5c79284e478",
    "libblkid-2.41.6-r1.apk": "0372923ddcaa28ec8f97992d2a03338ab6dde89686727c6ee54c210725e84724",
    "libcom_err-1.47.3-r0.apk": "d47a976ac1c3480b420b2ab48d3cf8585b0283bd7f1fdd0be544c61fbda05713",
    "libeconf-0.8.3-r0.apk": "d450d85a7ee3b9940639c0f6ea2f8b7feea821bbc3828256ec784437082aefde",
}
subprocess.run(
    [
        "go",
        "build",
        "-mod=readonly",
        "-trimpath",
        "-ldflags=-s -w",
        "-o",
        str(image / "bridge"),
        "./guest",
    ],
    cwd=root / "link",
    env={**os.environ, "GOOS": "linux", "GOARCH": "arm64", "CGO_ENABLED": "0"},
    check=True,
)

# newc: the build host need not support Unix permissions, devices or symlinks.
entries = {}
# Preserve the package origin, exact Aports recipe and license of the binaries
# in the image. The installed database otherwise misses the initramfs extras.
manifest = []


def record_package(name, version, origin, commit, license_id):
    manifest.append(
        f"{name} {version} · {license_id}\n"
        f"https://gitlab.alpinelinux.org/alpine/aports/-/tree/{commit}/main/{origin}"
    )


def record_apk(archive):
    meta = dict(
        line.split(" = ", 1)
        for line in archive.extractfile(".PKGINFO").read().decode().splitlines()
        if " = " in line
    )
    record_package(
        *(meta[k] for k in ("pkgname", "pkgver", "origin", "commit", "license"))
    )


for pkg in [alpine] + [fetch(n, d) for n, d in packages.items()]:
    with tarfile.open(pkg) as archive:
        if pkg == alpine:
            db = archive.extractfile("./lib/apk/db/installed").read().decode()
            for block in db.strip().split("\n\n"):
                meta = dict(
                    line.split(":", 1) for line in block.splitlines() if ":" in line
                )
                record_package(*(meta[k] for k in ("P", "V", "o", "c", "L")))
        else:
            record_apk(archive)
        for item in archive:
            name = item.name.removeprefix("./")
            if not name or name.startswith(".") or name == "dev/console":
                continue
            # The complete minirootfs is already in root.tar.gz. PID 1 only
            # needs BusyBox, musl and the filesystem tools before chroot.
            if pkg == alpine and not (
                item.isdir()
                or name in ("bin/busybox", "lib/ld-musl-aarch64.so.1", "lib/libc.musl-aarch64.so.1")
                or (item.issym() and item.linkname == "/bin/busybox")
            ):
                continue
            if pkg != alpine and not (
                name in ("sbin/mke2fs", "etc/mke2fs.conf") or ".so." in name
            ):
                continue
            if item.isdir():
                entries[name] = (0o040000 | item.mode, b"")
            elif item.issym():
                entries[name] = (0o120777, item.linkname.encode())
            elif item.isfile():
                entries[name] = (0o100000 | item.mode, archive.extractfile(item).read())
entries["modules"] = (0o040755, b"")
with tarfile.open(kernel) as archive:
    record_apk(archive)
    v = archive.extractfile("boot/vmlinuz-virt").read()
    v = zlib.decompress(v[v.index(b"\x1f\x8b\x08") :], 31)
    assert v[56:60] == b"ARMd"
    (image / "Image").write_bytes(v)
    mods = [
        "crc16",
        "mbcache",
        "jbd2",
        "ext4",
        "virtio_blk",
        "rng-core",
        "virtio-rng",
        "failover",
        "net_failover",
        "virtio_net",
        "netfs",
        "9pnet",
        "9pnet_virtio",
        "9p",
    ]
    for i, mod in enumerate(mods):
        path = next(n for n in archive.getnames() if n.endswith("/" + mod + ".ko.gz"))
        entries[f"modules/{i:02}-{mod}.ko"] = (
            0o100644,
            gzip.decompress(archive.extractfile(path).read()),
        )
entries["dev/console"] = (0o020600, b"")
entries["root.tar.gz"] = (0o100600, alpine.read_bytes())
entries["bridge"] = (0o100755, (image / "bridge").read_bytes())
# Avoid resolving a global install under TCG. The upstream release lock
# pins the complete dependency tree and gives us a real package count.
lock = fetch(
    "mobile-pi-1.10.0.lock",
    "2f250ebb39c2aeaff2e9bca4f448ef20b9f12bb15e823d62b73b327661584e2e",
    "https://github.com/earendil-works/pi/releases/download/v1.10.0/pi-coding-agent-install-package-lock.json",
).read_bytes()
packages = json.loads(lock)["packages"]
entries["package-lock.json"] = (0o100644, lock)
entries["package.json"] = (0o100644, json.dumps(packages[""]).encode())
entries["package-count"] = (0o100644, str(len(packages) - 1).encode())
for name in ("axiom-compaction.js", "axiom-chat.js", "axiom-proxy.js"):
    entries[name] = (0o100600, (root / "pi" / name).read_bytes())
entries["init"] = (
    0o100755,
    (root / "mobile/init").read_bytes().replace(b"\r\n", b"\n"),
)
entries["TRAILER!!!"] = (0, b"")
blob = io.BytesIO()
for ino, (name, (mode, data)) in enumerate(entries.items(), 1):
    dev = (5, 1) if name == "dev/console" else (0, 0)
    nums = (ino, mode, 0, 0, 1, 0, len(data), 0, 1, *dev, len(name.encode()) + 1, 0)
    blob.write(("070701" + "".join(f"{i:08x}" for i in nums) + name + "\0").encode())
    blob.write(b"\0" * (-blob.tell() % 4))
    blob.write(data)
    blob.write(b"\0" * (-blob.tell() % 4))
(image / "initrd").write_bytes(gzip.compress(blob.getvalue(), compresslevel=9, mtime=0))
(image / "alpine-packages.txt").write_text(
    "\n\n".join(manifest) + "\n", encoding="utf-8"
)
print("Built", image)
