package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestProjectUpdateLAN(t *testing.T) {
	if len(networks()) == 0 {
		t.Skip("no private IPv4 LAN")
	}
	a, _ := testNode(t, "source", false)
	b, _ := testNode(t, "copy", false)
	pair(t, a, b, "LAN")
	src := t.TempDir()
	write := func(dir, path, data string) {
		file := filepath.Join(dir, path)
		if e := os.MkdirAll(filepath.Dir(file), 0700); e != nil {
			t.Fatal(e)
		}
		if e := os.WriteFile(file, []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
	}
	verify := func(dir, path, data string) {
		got, e := os.ReadFile(filepath.Join(dir, path))
		if e != nil || string(got) != data {
			t.Fatalf("%s: %q, %v", path, got, e)
		}
	}
	offer := func(base string) *transfer {
		id := run(t, a, command{Op: "offer", Key: b.key, Name: "sample", Path: src, Cwd: src, Code: base}).(string)
		var j *transfer
		wait(t, "receive offer", func() bool { b.Lock(); defer b.Unlock(); j = b.jobs[id]; return j != nil })
		run(t, b, command{Op: "receive", Key: a.key, Code: id})
		wait(t, "download", func() bool { b.Lock(); defer b.Unlock(); return j.done || j.preview != nil || j.failed })
		if j.failed {
			t.Fatal(j.last)
		}
		return j
	}
	apply := func(j *transfer) {
		run(t, b, command{Op: "applySync", Key: a.key, Code: j.ID})
		wait(t, "apply", func() bool { b.Lock(); defer b.Unlock(); return j.done || j.failed })
		wait(t, "ack", func() bool { a.Lock(); defer a.Unlock(); return a.jobs[j.ID] == nil })
	}
	write(src, "file", "first")
	write(src, "local", "original")
	write(src, "deleted", "keep")
	write(src, ".git/HEAD", "initial")
	first := offer("")
	dest := first.path
	if _, _, e := b.baseline(first.ID, secret(32)); e == nil {
		t.Fatal("wrong key accepted")
	}
	if e := os.Remove(filepath.Join(filepath.Dir(dest), "received.json")); e != nil {
		t.Fatal(e)
	}
	write(dest, "local", "my edits")
	write(src, "file", "second")
	write(src, "src/new", "added")
	write(src, ".git/HEAD", "changed")
	write(src, ".env", "not copied")
	os.Remove(filepath.Join(src, "deleted"))
	j := offer(first.ID)
	p := j.preview
	if p.Added != 1 || p.Changed != 1 || p.Conflicts != 0 || p.Kept != 1 {
		t.Fatalf("%+v", p)
	}
	verify(dest, "file", "first") // download isn't authorization to write
	apply(j)
	if j.failed || j.updated != 2 {
		t.Fatal(j.last, j.updated)
	}
	verify(dest, "file", "second")
	verify(dest, "src/new", "added")
	verify(dest, "local", "my edits")
	verify(dest, "deleted", "keep")
	verify(dest, ".git/HEAD", "initial")
	if _, e := os.Stat(filepath.Join(dest, ".env")); !os.IsNotExist(e) {
		t.Fatal("private file synced")
	}
	j = offer(first.ID)
	if len(j.preview.changes) != 0 || j.preview.Conflicts != 0 {
		t.Fatal("stale baseline")
	}
	apply(j)
	write(src, "file", "third")
	j = offer(first.ID)
	write(dest, "file", "late edit")
	apply(j)
	if !j.failed {
		t.Fatal("applied stale preview")
	}
	verify(dest, "file", "late edit")
	j = offer(first.ID)
	if j.preview.Conflicts != 1 {
		t.Fatal("missing conflict")
	}
	if _, err := b.handle(command{Op: "applySync", Key: a.key, Code: j.ID}); err == nil {
		t.Fatal("accepted conflict")
	}
	run(t, b, command{Op: "cancelTransfer", Key: a.key, Code: j.ID})
	verify(dest, "file", "late edit")
	wait(t, "conflict notice", func() bool { a.Lock(); defer a.Unlock(); return a.jobs[j.ID] == nil })
	if e := os.Rename(dest, dest+"-moved"); e != nil {
		t.Fatal(e)
	}
	id := run(t, a, command{Op: "offer", Key: b.key, Name: "sample", Path: src, Cwd: src, Code: first.ID}).(string)
	a.Lock()
	outgoing := a.jobs[id]
	a.Unlock()
	wait(t, "new offer", func() bool { b.Lock(); defer b.Unlock(); return b.jobs[id] != nil })
	run(t, b, command{Op: "receive", Key: a.key, Code: id})
	wait(t, "stale copy notice", func() bool { a.Lock(); defer a.Unlock(); return outgoing.failed && outgoing.stale })
	verify(dest+"-moved", "file", "late edit")
}

func TestSyncPath(t *testing.T) {
	for _, p := range []string{"../outside", "a/.git/HEAD", ".GIT/config", "a/.env.local", ".axiom-proxy", "id_rsa", "sub/node_modules/tool", ".pi/agent/key", ".git", ".aws/token", "key.pem", "foo\\bar"} {
		if syncPath(p) {
			t.Fatal(p)
		}
	}
	if !syncPath("src/файл.ts") {
		t.Fatal("rejected normal file")
	}
}
