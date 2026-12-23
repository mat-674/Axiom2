package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testNode(t *testing.T, name string, mesh bool, hook ...func(*node, object)) (*node, chan object) {
	t.Helper()
	events := make(chan object, 500)
	var n *node
	var e error
	n, e = open(t.TempDir(), func(event object) {
		for _, h := range hook {
			h(n, event)
		}
		events <- event
	})
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { n.Lock(); defer n.Unlock(); n.shutdown() })
	run(t, n, command{Op: "configure", Settings: settings{Name: name, Enabled: true, Mesh: mesh, Peers: "tls://127.0.0.1:1", Transit: "off"}})
	return n, events
}
func run(t *testing.T, n *node, c command) any {
	t.Helper()
	v, e := n.handle(c)
	if e != nil {
		t.Fatal(c.Op, e)
	}
	return v
}
func wait(t *testing.T, label string, check func() bool) {
	t.Helper()
	until := time.Now().Add(14 * time.Second)
	for time.Now().Before(until) {
		if check() {
			return
		}
		time.Sleep(40 * time.Millisecond)
	}
	t.Fatal("timeout:", label)
}
func routeReady(n *node, k, via string, access int) bool {
	n.Lock()
	defer n.Unlock()
	r := n.best(k)
	return r != nil && r.via == via && r.access == access
}
func pair(t *testing.T, a, b *node, via string) {
	t.Helper()
	code := run(t, a, command{Op: "invite"}).(string)
	if via == "Mesh" {
		var i invitation
		json.Unmarshal([]byte(code[7:]), &i)
		i.LAN = nil
		v, _ := json.Marshal(i)
		code = "axiom2:" + string(v)
	}
	run(t, b, command{Op: "join", Code: code})
	wait(t, "pending invite", func() bool { a.Lock(); defer a.Unlock(); return a.pending[b.key] != nil })
	if _, err := a.handle(command{Op: "send", Key: b.key, Body: json.RawMessage(`{}`)}); err == nil {
		t.Fatal("access before approval")
	}
	run(t, a, command{Op: "accept", Key: b.key})
	wait(t, "mutual full control", func() bool { return routeReady(a, b.key, via, 2) && routeReady(b, a.key, via, 2) })
	for n, key := range map[*node]string{a: b.key, b: a.key} {
		restored, err := open(n.dir, func(object) {})
		if err != nil {
			t.Fatal(err)
		}
		if p := restored.cfg.Contacts[key]; p == nil || p.Access != 2 || !p.Library || !p.Folders {
			t.Fatal("full grant not persisted")
		}
	}
	if _, err := a.handle(command{Op: "accept", Key: b.key}); err == nil {
		t.Fatal("reused invitation")
	}
}
func TestLAN(t *testing.T) {
	if len(networks()) == 0 {
		t.Skip("no private IPv4 LAN")
	}
	a, events := testNode(t, "ПК", false)
	b, _ := testNode(t, "Android", false)
	pair(t, a, b, "LAN")
	run(t, b, command{Op: "send", Key: a.key, Body: json.RawMessage(`{"kind":"watch","access":3}`)})
	wait(t, "authorized packet", func() bool {
		select {
		case m := <-events:
			return m["kind"] == "message" && m["access"] == 2 && m["key"] == b.key
		default:
			return false
		}
	})
	block := command{Op: "send", Key: b.key, Body: json.RawMessage(`{"kind":"chunk","data":"verified"}`)}
	run(t, a, block)
	a.Lock()
	a.cfg.Contacts[b.key].Library = false // grant from an older build
	a.Unlock()
	if _, err := a.handle(block); err == nil {
		t.Fatal("old control grants must not expose the library")
	}
	run(t, a, command{Op: "allow", Key: b.key, Access: 1})
	wait(t, "read only", func() bool { return routeReady(b, a.key, "LAN", 1) })
	if !routeReady(a, b.key, "LAN", 2) {
		t.Fatal("changing one direction changed the other")
	}
	for _, op := range []string{"attach", "folder", "new"} {
		if _, err := b.handle(command{Op: "send", Key: a.key, Body: json.RawMessage(`{"kind":"command","command":{"op":"` + op + `"}}`)}); err == nil {
			t.Fatal("read only", op)
		}
	}
	if _, err := b.handle(command{Op: "send", Key: a.key, Body: json.RawMessage(`{"kind":"command","command":{"op":"prompt"}}`)}); err == nil {
		t.Fatal("read only control")
	}
	for _, stale := range []string{`{"kind":"chunk","data":"private"}`, `{"kind":"view","sync":{}}`, `{"kind":"view","view":{"dialogs":[{}]}}`, `{"kind":"view","view":{"commands":[{}]}}`, `{"kind":"view","list":[{"chats":[{"file":"saved.jsonl"}]}]}`} {
		if _, err := a.handle(command{Op: "send", Key: b.key, Body: json.RawMessage(stale)}); err == nil {
			t.Fatal("private state after downgrade", stale)
		}
	}
	project := t.TempDir()
	data := make([]byte, chunk*5+52)
	rand.Read(data)
	if e := os.WriteFile(filepath.Join(project, "file"), data, 0600); e != nil {
		t.Fatal(e)
	}
	id := run(t, a, command{Op: "offer", Key: b.key, Path: project, Name: "sample"}).(string)
	wait(t, "offer via LAN", func() bool { b.Lock(); defer b.Unlock(); return b.jobs[id] != nil && !b.jobs[id].accepted })
	b.Lock()
	job := b.jobs[id]
	b.Unlock()
	run(t, b, command{Op: "receive", Key: a.key, Code: id})
	wait(t, "download via LAN", func() bool { b.Lock(); defer b.Unlock(); return job.done })
	path := job.path
	b.Lock()
	_, held := b.jobs[id]
	received := b.completed[id]
	b.Unlock()
	if held || received.Key != a.key || received.Offer != job.offer {
		t.Fatal("completed copy still holds a transfer slot or lost its receipt")
	}
	// Simulate a lost ack followed by another offer after a client restart.
	reopened, err := open(b.dir, func(object) {})
	if err != nil {
		t.Fatal(err)
	}
	reopened.inboxCopies()
	fake := &route{key: a.key, send: make(chan frame, 1)}
	reopened.transferFrame(fake, frame{Type: "offer", Offer: &job.offer})
	select {
	case ack := <-fake.send:
		if ack.Type != "received" || *ack.Offer != job.offer {
			t.Fatal("wrong receipt")
		}
	default:
		t.Fatal("duplicate offer after restart")
	}
	result, e := os.ReadFile(filepath.Join(path, "file"))
	if e != nil || !bytes.Equal(data, result) {
		t.Fatal("wrong data", e)
	}
	id = run(t, a, command{Op: "offer", Key: b.key, Path: project, Name: "decline"}).(string)
	wait(t, "second offer", func() bool { b.Lock(); defer b.Unlock(); return b.jobs[id] != nil })
	run(t, b, command{Op: "cancelTransfer", Key: a.key, Code: id})
	wait(t, "sender stopped after decline", func() bool { a.Lock(); defer a.Unlock(); return a.jobs[id] == nil })
	// The same key and the reduced permissions must survive a restart.
	a.Lock()
	a.shutdown()
	a.Unlock()
	restored, err := open(a.dir, func(object) {})
	if err != nil {
		t.Fatal(err)
	}
	if p := restored.cfg.Contacts[b.key]; restored.key != a.key || p.Access != 1 || p.Library || p.Folders {
		t.Fatal("lost pairing or permission")
	}
	a = restored
	t.Cleanup(func() { a.Lock(); defer a.Unlock(); a.shutdown() })
	a.Lock()
	err = a.start()
	a.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	wait(t, "resume", func() bool { return routeReady(a, b.key, "LAN", 2) && routeReady(b, a.key, "LAN", 1) })
	run(t, a, command{Op: "revoke", Key: b.key})
	wait(t, "revoke", func() bool { b.Lock(); defer b.Unlock(); return b.best(a.key) == nil })
	if _, e = a.handle(command{Op: "allow", Key: b.key, Access: 2}); e == nil {
		t.Fatal("re-grant to revoked peer")
	}
}
func TestQuietRoute(t *testing.T) {
	now := time.Now()
	r := &route{key: "b", via: "LAN", access: 2, ms: 37, seen: now, send: make(chan frame, 12)}
	if r.checkQuiet(now.Add(heartbeat)) || r.ms != 37 {
		t.Fatal("one delayed heartbeat should not affect the display")
	}
	if !r.checkQuiet(now.Add(2*heartbeat)) || r.ms != 0 || !r.quiet || r.checkQuiet(now.Add(3*heartbeat)) {
		t.Fatal("expected one transition, not a stale RTT or repeated notices")
	}
	var states int
	n := &node{
		cfg:        config{Contacts: map[string]*contact{"b": {}, "a": {}}},
		routes:     map[string]map[string]*route{"b": {"LAN": r}},
		candidates: map[string][]string{},
		out: func(m object) {
			states++
			peers := m["devices"].([]object)
			if peers[0]["key"] != "a" || peers[1]["quiet"] != false || peers[1]["remote"] != 2 {
				t.Fatal("wrong device order or grant after recovery")
			}
		},
	}
	for range 2 {
		if !n.receive(r, frame{Type: "ping"}) {
			t.Fatal("lost the authenticated route")
		}
	}
	if states != 1 || r.quiet || n.best("b") != r {
		t.Fatal("any incoming traffic should clear the hint exactly once")
	}
}

func TestRouteBackpressure(t *testing.T) {
	// No connection: trying to close a healthy route here would panic.
	r := &route{send: make(chan frame, 12)}
	for range 10 {
		if !r.queue(frame{Type: "packet"}) {
			t.Fatal("early backpressure")
		}
	}
	if r.queue(frame{Type: "packet"}) || !r.queue(frame{Type: "ping"}) || !r.queue(frame{Type: "grant"}) {
		t.Fatal("packets must leave space for control frames")
	}
	if r.queue(frame{Type: "pong"}) {
		t.Fatal("a full queue should skip the heartbeat")
	}
	for range 3 {
		<-r.send
	}
	if !r.queue(frame{Type: "packet"}) {
		t.Fatal("route didn't accept a retry after draining")
	}
}

func TestChatReconnect(t *testing.T) {
	if len(networks()) == 0 {
		t.Skip("no private IPv4 LAN")
	}
	a, _ := testNode(t, "computer", false)
	b, _ := testNode(t, "phone", false)
	pair(t, a, b, "LAN")
	run(t, a, command{Op: "allow", Key: b.key, Access: 1})
	wait(t, "read only", func() bool { return routeReady(b, a.key, "LAN", 1) })
	b.Lock()
	old := b.best(a.key)
	old.close()
	b.Unlock()
	wait(t, "new authenticated route", func() bool {
		b.Lock()
		defer b.Unlock()
		r := b.best(a.key)
		return r != nil && r != old && r.access == 1
	})
	run(t, b, command{Op: "reconnect", Key: a.key})
	if _, err := b.handle(command{Op: "reconnect", Key: secret(32)}); err == nil {
		t.Fatal("reconnect should only target a saved contact")
	}
}

func TestResumeAfterLANLoss(t *testing.T) {
	if len(networks()) == 0 {
		t.Skip("no private IPv4 LAN")
	}
	a, _ := testNode(t, "source", false)
	var interrupted atomic.Bool
	var restored atomic.Bool
	var restarted atomic.Bool
	var saved string
	// progress() runs under the registry lock. Drop only the LAN route
	// immediately after flushing four blocks to the receiver's partial file.
	b, _ := testNode(t, "receiver", false, func(n *node, event object) {
		if event["status"] != "Получение · LAN" {
			return
		}
		if !interrupted.Swap(true) {
			saved = event["path"].(string)
			r := n.routes[a.key]["LAN"]
			delete(n.routes[a.key], "LAN")
			r.close()
		} else if event["offset"].(int64) <= 4*chunk || event["path"] != saved {
			restarted.Store(true)
		}
		if event["offset"].(int64) > 4*chunk {
			restored.Store(true)
		}
	})
	pair(t, a, b, "LAN")
	project := t.TempDir()
	data := make([]byte, 12*chunk+7)
	rand.Read(data)
	if err := os.WriteFile(filepath.Join(project, "file"), data, 0600); err != nil {
		t.Fatal(err)
	}
	id := run(t, a, command{Op: "offer", Key: b.key, Path: project, Name: "resume"}).(string)
	wait(t, "offer", func() bool { b.Lock(); defer b.Unlock(); return b.jobs[id] != nil })
	b.Lock()
	j := b.jobs[id]
	b.Unlock()
	run(t, b, command{Op: "receive", Key: a.key, Code: id})
	wait(t, "resumed transfer", func() bool { b.Lock(); defer b.Unlock(); return j.done })
	dest := j.path
	if !interrupted.Load() || !restored.Load() || restarted.Load() {
		t.Fatal("download did not resume at the next block")
	}
	result, err := os.ReadFile(filepath.Join(dest, "file"))
	if err != nil || !bytes.Equal(data, result) {
		t.Fatal("wrong data", err)
	}
	if _, err = os.Stat(saved); !os.IsNotExist(err) {
		t.Fatal("partial file not removed")
	}
	wait(t, "completion acknowledged", func() bool { a.Lock(); defer a.Unlock(); return a.jobs[id] == nil })
}

func TestMesh(t *testing.T) {
	a, _ := testNode(t, "left", true)
	b, _ := testNode(t, "right", true)
	u, _ := url.Parse("tls://127.0.0.1:0")
	listener, err := a.ygg.Listen(u, "")
	if err != nil {
		t.Fatal(err)
	}
	u.Host = listener.Addr().String()
	if err = b.ygg.AddPeer(u, ""); err != nil {
		t.Fatal(err)
	}
	wait(t, "local mesh", func() bool {
		for _, p := range b.ygg.GetPeers() {
			if p.Up {
				return true
			}
		}
		return false
	})
	pair(t, a, b, "Mesh")
	a.Lock()
	r := a.routes[b.key]["Mesh"]
	ok := r != nil && a.receive(r, frame{Type: "offer", Offer: &offer{ID: secret(32), Digest: secret(32), Name: "bad", Port: 2000, Size: 5}})
	count := len(a.jobs)
	a.Unlock()
	if ok || count != 0 {
		t.Fatal("mesh must not accept projects")
	}
	if _, err := a.handle(command{Op: "offer", Key: b.key, Path: t.TempDir(), Name: "bad"}); err == nil {
		t.Fatal("mesh must not send projects")
	}
}
func TestIdentityAndDefault(t *testing.T) {
	dir := t.TempDir()
	a, err := open(dir, func(object) {})
	if err != nil {
		t.Fatal(err)
	}
	b, err := open(dir, func(object) {})
	if err != nil || a.key != b.key || a.cfg.Settings.Enabled {
		t.Fatal("expected persistent key and network off")
	}
	if _, e := a.handle(command{Op: "invite"}); e == nil {
		t.Fatal("invited while offline")
	}
	if a.validInvite("") {
		t.Fatal("empty invite")
	}
	a.token = secret(24)
	a.expires = time.Now().Add(-1 * time.Second)
	if a.validInvite(a.token) {
		t.Fatal("expired invite")
	}
}
func TestLANOnly(t *testing.T) {
	_, lan, _ := net.ParseCIDR("192.168.11.3/24")
	for _, addr := range []string{"192.168.12.2", "127.0.0.1", "8.8.8.8", "::1", "100.65.1.1", "10.0.0.1"} {
		if onLink(net.ParseIP(addr), []*net.IPNet{lan}) {
			t.Fatal(addr)
		}
	}
	for _, value := range []string{"localhost:8000", "example.net:443", "127.0.0.1:8000", "1.1.1.1:53", "[::1]:8000", "1.1.1.1:http"} {
		if address(value, true) != nil || address(value, false) != nil {
			t.Fatal(value)
		}
	}
	if !onLink(net.ParseIP("192.168.11.2"), []*net.IPNet{lan}) {
		t.Fatal("local IP not detected")
	}
}
func TestLANReconnectHints(t *testing.T) {
	const connected = "192.168.11.3:12345"
	advertised := []string{"192.168.98.3:12345"}
	hints := lanHints(advertised, connected)
	if len(hints) != 2 || hints[0] != connected || hints[1] != advertised[0] || len(lanHints(hints, connected)) != 2 {
		t.Fatal(hints)
	}
	if len(lanHints(make([]string, 12), connected)) != 12 || len(lanHints(nil, connected)) != 1 {
		t.Fatal("reconnect hints must stay bounded even for empty or full advertisements")
	}
}

func TestLANSocket(t *testing.T) {
	for name, want := range map[string]bool{"wlan0": true, "eth0": true, "usb1": true, "rmnet_data0": false, "ccmni0": false, "tun0": false, "wg0": false, "unknown": false} {
		if lanInterface(net.Interface{Name: name, Flags: net.FlagUp | net.FlagBroadcast}, true) != want {
			t.Fatal(name)
		}
	}
	peer := net.ParseIP("10.23.1.25")
	wifi := &net.IPNet{IP: net.ParseIP("10.23.1.5"), Mask: net.CIDRMask(24, 32)}
	other := &net.IPNet{IP: net.ParseIP("10.1.0.2"), Mask: net.CIDRMask(8, 32)}
	nets := []*net.IPNet{other, wifi}
	if !lanSource(peer, nil, nets).Equal(wifi.IP) || !lanSource(peer, wifi.IP, nets).Equal(wifi.IP) || lanSource(peer, net.ParseIP("10.23.1.12"), nets) != nil {
		t.Fatal("transfer must use an address of the matching LAN interface")
	}
}
func TestArchive(t *testing.T) {
	root := t.TempDir()
	dir := t.TempDir()
	for _, name := range []string{".git/HEAD", "src/app.js", ".env.local", ".git/hooks/pre-commit", "sub/.git/hooks/pre-commit", "node_modules/a.js", "auth.json", "mcp.json", "release.jks", "id_ecdsa", ".kube/config", ".pi/agent/sessions/hidden.jsonl", "sub/.pi/sessions/hidden.jsonl"} {
		p := filepath.Join(root, name)
		os.MkdirAll(filepath.Dir(p), 0700)
		os.WriteFile(p, []byte(name), 0600)
	}
	f, e := os.CreateTemp(t.TempDir(), "zip")
	if e != nil {
		t.Fatal(e)
	}
	if e = pack(context.Background(), f, root, "", root); e != nil {
		t.Fatal(e)
	}
	f.Close()
	if e = unpack(context.Background(), f.Name(), dir, false); e != nil {
		t.Fatal(e)
	}
	files := []string{}
	filepath.Walk(dir, func(p string, i os.FileInfo, e error) error {
		if !i.IsDir() {
			files = append(files, i.Name())
		}
		return nil
	})
	if strings.Join(files, ",") != "HEAD,app.js" {
		t.Fatal(files)
	}
	for _, name := range []string{"../outside", "project/../../escape", "project/C:bad", "sessions/foo.js", "project/a\\..\\b", "project/b.", "project/./bad"} {
		f, _ := os.CreateTemp(t.TempDir(), "zip")
		z := zip.NewWriter(f)
		z.Create(name)
		z.Close()
		f.Close()
		if unpack(context.Background(), f.Name(), dir, true) == nil {
			t.Fatal(name)
		}
	}
}

func TestSharedHistory(t *testing.T) {
	project, history := t.TempDir(), t.TempDir()
	cwd := "/work/projects/test"
	for name, path := range map[string]string{"wanted.jsonl": cwd, "other.jsonl": "/work/projects/test2", "private.txt": cwd} {
		data, _ := json.Marshal(object{"type": "session", "id": "pi", "cwd": path})
		if err := os.WriteFile(filepath.Join(history, name), append(data, '\n'), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(history, "broken.jsonl"), []byte("not a session"), 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(t.TempDir(), "zip")
	if err != nil {
		t.Fatal(err)
	}
	if err := pack(t.Context(), f, project, history, cwd); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if unpack(t.Context(), f.Name(), t.TempDir(), false) == nil {
		t.Fatal("unannounced session")
	}
	out := t.TempDir()
	if err := unpack(t.Context(), f.Name(), out, true); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(filepath.Join(out, "sessions"))
	if err != nil || len(files) != 1 || files[0].Name() != "wanted.jsonl" {
		t.Fatal(files, err)
	}
	if _, err = os.Stat(filepath.Join(out, "project")); err != nil {
		t.Fatal("empty project", err)
	}
}
