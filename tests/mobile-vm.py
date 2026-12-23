"""Smoke-test the APK guest on a host QEMU. Always uses a disposable disk."""

import argparse
import base64
import io
import json
import os
import queue
import shutil
import socket
import subprocess
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Model(BaseHTTPRequestHandler):
    calls = 0
    token = "1234567890abcdef" * 2

    def do_GET(self):
        if self.path in ('/axiom-fixture', '/fixture.tgz'):
            # Serve a deterministic package from this test instead of trusting a
            # public npm name. No install scripts or external dependencies.
            package = {'name': 'axiom-fixture', 'version': '1.0.0', 'pi': {'skills': ['./skills']}}
            if self.path == '/fixture.tgz':
                archive = io.BytesIO()
                with tarfile.open(fileobj=archive, mode='w:gz') as tar:
                    for path, data in {
                        'package.json': json.dumps(package).encode(),
                        'skills/npm-demo/SKILL.md': b'---\nname: npm-demo\ndescription: npm fixture\n---\ndemo\n',
                    }.items():
                        info = tarfile.TarInfo('package/' + path)
                        info.size = len(data)
                        tar.addfile(info, io.BytesIO(data))
                body = archive.getvalue()
                mime = 'application/octet-stream'
            else:
                package['dist'] = {'tarball': f'http://192.0.2.2:{self.server.server_port}/fixture.tgz'}
                body = json.dumps({'name': package['name'], 'dist-tags': {'latest': '1.0.0'},
                                   'versions': {'1.0.0': package}}).encode()
                mime = 'application/json'
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path != '/v1/models' or self.headers.get('Authorization') != 'Bearer ' + self.token:
            self.send_error(403)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"fixture"}]}')

    def do_POST(self):
        if (
            self.path != "/v1/chat/completions"
            or self.headers.get("Authorization") != "Bearer " + self.token
        ):
            self.send_error(403)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert payload["model"] == "fixture" and "ping-273" in str(payload["messages"])
        Model.calls += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [
            ({"role": "assistant"}, None),
            ({"content": "pong-892"}, None),
            ({}, "stop"),
        ]:
            event = {
                "id": "test",
                "object": "chat.completion.chunk",
                "model": "fixture",
                "created": 1,
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def boot(qemu, root, port, share, resume=None):
    first = resume is None
    args = [
        qemu,
        "-nodefaults",
        "-no-reboot",
        "-display",
        "none",
        "-machine",
        "virt",
        "-cpu",
        "max",
        "-accel",
        "tcg,thread=multi,tb-size=96",
        "-smp",
        "2",
        "-m",
        "1408",
        "-kernel",
        "Image",
        "-initrd",
        "initrd",
        "-append",
        "console=ttyAMA0 panic=1"
        + (" axiom.new" if first else "")
        + (" axiom.share" if share else ""),
        "-drive",
        "file=disk.raw,format=raw,if=none,id=d",
        "-device",
        "virtio-blk-pci,drive=d",
        "-device",
        "virtio-rng-pci",
        "-netdev",
        "user,id=n,net=192.0.2.0/24,ipv6=off",
        "-device",
        "virtio-net-pci,netdev=n,romfile=",
        "-serial",
        "file:boot.log",
        "-device",
        "virtio-serial-pci",
        "-chardev",
        "stdio,id=c,signal=off",
        "-device",
        "virtserialport,chardev=c,name=dev.axiom.bridge",
    ]
    if share:
        project = root / "work/projects/demo"
        project.mkdir(parents=True, exist_ok=True)
        (project / "from-host").write_text("host-273\n", encoding="utf-8")
        (project / "from-guest").unlink(missing_ok=True)
        args += [
            "-fsdev",
            "local,id=work,path=work,security_model=none",
            "-device",
            "virtio-9p-pci,fsdev=work,mount_tag=axiom",
        ]
    # QEMU's Windows stdio backend consumes a byte even when the virtio
    # queue is full. This corrupts JSON on back-to-back writes. Use the
    # flow-controlled socket backend for this host-only test; the guest
    # still sees just its virtio port. Linux and Android use POSIX stdio.
    with socket.socket() as listener:
        windows = os.name == "nt"
        if windows:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(30)
            args[args.index("stdio,id=c,signal=off")] = (
                f"socket,id=c,host=127.0.0.1,port={listener.getsockname()[1]}"
            )
        pipe = subprocess.DEVNULL if windows else subprocess.PIPE
        q = subprocess.Popen(args, cwd=root, stdin=pipe, stdout=pipe)
        try:
            if windows:
                with listener.accept()[0] as conn:
                    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    with conn.makefile("rb") as reader, conn.makefile("wb") as writer:
                        return exercise(q, root, port, share, resume, reader, writer)
            return exercise(q, root, port, share, resume, q.stdout, q.stdin)
        except BaseException:
            if (root / "boot.log").exists():
                print((root / "boot.log").read_text(errors="replace")[-2200:])
            raise
        finally:
            if q.poll() is None:
                q.kill()
            q.wait()


def exercise(q, root, port, share, resume, reader, writer):
    first = resume is None
    started = time.monotonic()
    messages = queue.Queue()
    progress = {"apk": [], "npm": []}

    def read():
        try:
            for line in reader:
                messages.put(json.loads(line))
        except (OSError, ValueError) as error:
            messages.put(error)
        finally:
            messages.put(None)

    threading.Thread(target=read, daemon=True).start()

    def send(op, id="chat", **fields):
        print(
            f"{time.monotonic() - started:.1f}s >",
            op,
            fields.get("record", {}).get("type", ""),
            flush=True,
        )
        writer.write((json.dumps(dict(op=op, id=id, **fields)) + "\n").encode())
        writer.flush()

    def wait_for(check, seconds=180):
        deadline = time.monotonic() + seconds
        while True:
            try:
                msg = messages.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty as e:
                raise TimeoutError(f"No matching guest response in {seconds}s") from e
            if isinstance(msg, Exception):
                raise msg
            assert msg is not None, "Guest exited unexpectedly"
            if "status" in msg:
                stage = msg["status"]
                if stage in progress and msg["total"]:
                    assert 0 <= msg["done"] <= msg["total"], msg
                    progress[stage].append((msg["done"], msg["total"]))
                else:
                    print(f"{time.monotonic() - started:.1f}s", stage, flush=True)
            if msg.get("event", {}).get("type") == "response":
                print(
                    f"{time.monotonic() - started:.1f}s <",
                    msg["event"].get("id"),
                    flush=True,
                )
            if msg.get("end") and msg.get("error"):
                raise RuntimeError(msg)
            if msg.get("end") and msg.get("id") == "chat":
                raise RuntimeError(msg)
            if check(msg):
                return msg

    def rpc(cmd, **fields):
        send("send", record=dict(id=cmd, type=cmd, **fields))
        reply = wait_for(lambda m: m.get("event", {}).get("id") == cmd)["event"]
        assert reply["success"], reply
        return reply.get("data", {})

    try:
        wait_for(lambda m: m.get("status") == "ready", 1800)
        for stage, counts in progress.items():
            if first:
                assert len(counts) > 2 and counts == sorted(counts), (stage, counts)
                done, total = counts[-1]
                # apk reports before an install; npm reports after it finishes.
                assert done == total - (stage == "apk"), (stage, counts[-1])
                print(stage, total, "packages", flush=True)
            else:
                assert not counts, "A warm boot must not reinstall packages"
        send("term", "bash", project="demo", rows=26, cols=80)
        wait_for(lambda m: m.get("bytes"), 30)
        send("resize", "bash", rows=32, cols=100)
        probe = "read -r s < from-host; echo $s:vm >from-guest; " if share else ""
        send(
            "write",
            "bash",
            data="echo BEGIN; stty size; git --version; node --version; pwd; "
            + probe
            + "test ! -f ~/.pi/agent/auth.json && echo CLEAN-$(id -u); exit\n",
        )
        terminal = bytearray()

        def ended(m):
            terminal.extend(base64.b64decode(m.get("bytes", "")))
            return m.get("end") and m["id"] == "bash"

        wait_for(ended, 30)
        for expected in [b"32 100", b"git version", b"/work/projects/demo", b"CLEAN-0"]:
            assert expected in terminal, terminal
        if share:
            assert (root / "work/projects/demo/from-guest").read_text(
                encoding="utf-8"
            ).strip() == "host-273:vm"
        # A local fixture is used via Git's insteadOf: no package code or
        # credentials from the host, no dependency on a public repository.
        package = 'git:github.com/axiom-fixture/skills'

        npm = 'npm:axiom-fixture'

        def package_op(action, source=package):
            send('packages', 'pkg', action=action, source=source)
            result = wait_for(lambda m: m.get('id') == 'pkg', 240)
            assert not result.get('error'), result
            return result['packages']

        if first:
            assert package_op('list') == []
            send('term', 'setup', project='demo', rows=26, cols=80)
            wait_for(lambda m: m.get('bytes'), 30)
            send('write', 'setup', data=(
                f'echo registry=http://192.0.2.2:{port}/ > ~/.npmrc; '
                'mkdir -p /tmp/fixture/skills/demo; cd /tmp/fixture; git init -q; '
                "printf '%s\\n' '---' 'name: demo' 'description: Fixture skill' '---' 'demo' > skills/demo/SKILL.md; "
                'git add .; git -c user.email=test@example.test -c user.name=test commit -qm test; '
                'git config --global url.file:///tmp/fixture.insteadOf https://github.com/axiom-fixture/skills; exit\n'))
            wait_for(lambda m: m.get('end') and m['id'] == 'setup', 30)
            assert package_op('install') == [package]
            assert package_op('update') == [package]
            assert set(package_op('install', npm)) == {package, npm}
        else:
            assert set(package_op('list')) == {package, npm}, 'packages must survive a reboot'
        provider = {
            "api": "openai-completions",
            "baseUrl": f"http://192.0.2.2:{port}/v1",
            "models": [
                {
                    "id": "fixture",
                    "name": "VM fixture",
                    "reasoning": False,
                    "input": ["text"],
                    "contextWindow": 128000,
                    "maxTokens": 4000,
                }
            ],
        }
        send(
            "start",
            project="demo",
            file=resume or "",
            models={"providers": {"axiom-test": provider}},
            auth={"axiom-test": {"type": "api_key", "key": "vm-test"}},
            proxy=f"{port}:{Model.token}",
        )
        state = rpc("get_state")
        path = Path(state["sessionFile"])
        assert str(path).replace("\\", "/").startswith("/work/history/demo/"), state
        commands = rpc('get_commands')['commands']
        assert any(c['name'] == 'axiom-history-v1' for c in commands)
        assert any(c['name'] == 'skill:demo' for c in commands), commands
        assert any(c['name'] == 'skill:npm-demo' for c in commands), commands
        assert any(c['name'] == 'axiom-proxy-v1' for c in commands)
        assert any(c['name'] == 'axiom-providers-v1' for c in commands)
        send('providers', models={'providers': {'axiom-test': provider, 'axiom-added': provider}},
             auth={key: {'type': 'api_key', 'key': 'vm-test'} for key in ('axiom-test', 'axiom-added')},
             record={'id': 'add', 'type': 'prompt', 'message': '/axiom-providers-v1'})
        wait_for(lambda m: m.get('event', {}).get('id') == 'add')
        assert any(m['provider'] == 'axiom-added' for m in rpc('get_available_models')['models'])
        send('proxy', proxy='', record={'id': 'clear', 'type': 'prompt', 'message': '/axiom-proxy-v1'})
        wait_for(lambda m: m.get('event', {}).get('id') == 'clear')
        assert not any(m['provider'] == 'axiom-cliproxy' for m in rpc('get_available_models')['models'])
        send('proxy', proxy=f'{port}:{Model.token}', record={'id': 'refresh', 'type': 'prompt', 'message': '/axiom-proxy-v1'})
        wait_for(lambda m: m.get('event', {}).get('id') == 'refresh')
        models = rpc('get_available_models')['models']
        for name in ['axiom-test', 'axiom-cliproxy']:
            assert any(m['provider'] == name and m['id'] == 'fixture' for m in models), name
        if first:
            rpc("set_model", provider="axiom-cliproxy", modelId="fixture")
            rpc("prompt", message="ping-273")
            wait_for(lambda m: m.get("event", {}).get("type") == "agent_settled")
        else:
            assert path.name == resume
        history = rpc("get_messages")
        assert "pong-892" in str(history), history
        if share:
            assert "pong-892" in (root / "work/history/demo" / path.name).read_text(
                encoding="utf-8"
            )
        if not first:
            assert package_op('remove', npm) == [package]
            assert package_op('remove') == []
        send("shutdown")
        assert q.wait(timeout=15) == 0
        print(
            f"{time.monotonic() - started:.1f}s · PTY, tmpfs, Pi RPC, {'first turn' if first else 'restored history'}, shutdown OK",
            flush=True,
        )
        return path.name
    finally:
        if q.poll() is None:
            q.kill()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--qemu", default=os.environ.get("QEMU_AARCH64", "qemu-system-aarch64")
    )
    parser.add_argument(
        "--share",
        action="store_true",
        help="Test the 9p mount too (requires a QEMU with virtfs support)",
    )
    args = parser.parse_args()
    image = Path(__file__).resolve().parents[1] / ".tmp/alpine"
    with (
        tempfile.TemporaryDirectory(prefix="axiom-guest-") as temp,
        ThreadingHTTPServer(("127.0.0.1", 0), Model) as server,
    ):
        root = Path(temp)
        for name in ["Image", "initrd"]:
            shutil.copyfile(image / name, root / name)
        (root / "work").mkdir()
        with (root / "disk.raw").open("xb") as disk:
            disk.truncate(4 << 30)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_port
        try:
            session = boot(args.qemu, root, port, args.share)
            boot(args.qemu, root, port, args.share, session)
        finally:
            server.shutdown()
        assert Model.calls == 1, Model.calls
        print("OK · ARM64 guest. 9p:", "tested" if args.share else "not tested")


if __name__ == "__main__":
    main()
