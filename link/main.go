// Axiom Link is a child process, never a system service. Its only local API is
// inherited stdin/stdout. Network data cannot be dispatched as local commands.
package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/yggdrasil-network/yggdrasil-go/src/core"
)

type object = map[string]any

const (
	disabled  = "Доступ к устройству закрыт"
	maxPacket = 4 << 20
	meshLimit = 768 << 10
)

type contact struct {
	Key     string   `json:"key"`
	Name    string   `json:"name"`
	Access  int      `json:"access"`            // permission granted HERE, never copied from a peer
	Library bool     `json:"library,omitempty"` // old grants covered open projects only
	Folders bool     `json:"folders,omitempty"` // explicitly adding a local project by path
	LAN     []string `json:"lan,omitempty"`
}

// Only a locally confirmed new pairing gets these defaults. Never migrate
// an existing contact or derive our grants from the peer's hello.
func pairedContact(key, name string, lan []string) *contact {
	return &contact{Key: key, Name: name, LAN: lan, Access: 2, Library: true, Folders: true}
}

type settings struct {
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	Mesh    bool   `json:"mesh"`
	Direct  bool   `json:"direct"`
	Transit string `json:"transit"`
	Peers   string `json:"peers"`
}
type config struct {
	Seed     []byte              `json:"seed"`
	Settings settings            `json:"settings"`
	Contacts map[string]*contact `json:"contacts"`
	Port     int                 `json:"port"`
}
type command struct {
	Op       string          `json:"op"`
	ID       string          `json:"id"`
	Key      string          `json:"key"`
	Code     string          `json:"code"`
	Access   int             `json:"access"`
	Settings settings        `json:"settings"`
	Body     json.RawMessage `json:"body"`
	Path     string          `json:"path"`
	Cwd      string          `json:"cwd"`
	Profile  string          `json:"profile"`
	History  string          `json:"history"`
	Name     string          `json:"name"`
	Local    bool            `json:"local"`
}
type invitation struct {
	Key   string   `json:"key"`
	Token string   `json:"token"`
	LAN   []string `json:"lan"`
}
type node struct {
	sync.Mutex
	cfg         config
	dir, key    string
	cert        tls.Certificate
	out         func(object)
	ctx         context.Context
	cancel      context.CancelFunc
	udp         *quic.Transport
	sock        *net.UDPConn
	ygg         *core.Core
	mesh        *quic.Transport
	port        int
	addresses   []string
	routes      map[string]map[string]*route
	pending     map[string]*route
	pairing     map[string]invitation
	dialing     map[string]bool
	candidates  map[string][]string
	wan         string
	token       string
	expires     time.Time
	onlinePeers int
	transit     bool
	localPower  bool
	jobs        map[string]*transfer
	cancelled   map[string]decline
	completed   map[string]receipt
	inbox       string
}

func secret(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func validKey(key string) bool {
	b, e := hex.DecodeString(key)
	return e == nil && len(b) == 32 && key == strings.ToLower(key)
}
func validName(s string) bool {
	return len(strings.TrimSpace(s)) > 0 && len(s) <= 100 && !strings.ContainsAny(s, "\r\n\x00")
}
func open(dir string, out func(object)) (*node, error) {
	if !filepath.IsAbs(dir) {
		return nil, errors.New("bad data directory")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	n := &node{dir: dir, out: out, jobs: map[string]*transfer{}, cancelled: map[string]decline{}, completed: map[string]receipt{}, inbox: filepath.Join(dir, "Received")}
	data, err := os.ReadFile(filepath.Join(dir, "devices.json"))
	if errors.Is(err, os.ErrNotExist) {
		n.cfg.Seed = make([]byte, 32)
		rand.Read(n.cfg.Seed)
		n.cfg.Contacts = map[string]*contact{}
		name := "Axiom PC"
		if runtime.GOOS == "android" {
			name = "Axiom Android"
		}
		n.cfg.Settings = settings{Name: name, Transit: "off", Peers: defaultPeers}
		if err = n.save(); err != nil {
			return nil, err
		}
	} else if err != nil || json.Unmarshal(data, &n.cfg) != nil || len(n.cfg.Seed) != 32 || n.cfg.Contacts == nil {
		return nil, errors.New("Не удалось прочитать профиль устройств. Сохраните devices.json перед восстановлением.")
	}
	key := ed25519.NewKeyFromSeed(n.cfg.Seed)
	pub := key.Public().(ed25519.PublicKey)
	n.key = hex.EncodeToString(pub)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Unix(1, 0), NotAfter: time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC), KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, key)
	if err != nil {
		return nil, err
	}
	n.cert = tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	return n, nil
}
func (n *node) save() error {
	f, err := os.CreateTemp(n.dir, ".devices-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(n.cfg)
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(n.dir, "devices.json"))
}
func peerKey(s tls.ConnectionState) string {
	if len(s.PeerCertificates) != 1 {
		return ""
	}
	k, _ := s.PeerCertificates[0].PublicKey.(ed25519.PublicKey)
	return hex.EncodeToString(k)
}
func (n *node) tlsConfig(expected, protocol string) *tls.Config {
	// Device certificates have no DNS names or public CA. TLS verifies possession;
	// this callback pins the complete public key, not an IP or a display name.
	return &tls.Config{Certificates: []tls.Certificate{n.cert}, MinVersion: tls.VersionTLS13, NextProtos: []string{protocol}, ClientAuth: tls.RequireAnyClientCert, InsecureSkipVerify: true, SessionTicketsDisabled: true, VerifyConnection: func(s tls.ConnectionState) error {
		k := peerKey(s)
		if !validKey(k) || k == n.key || (expected != "" && k != expected) {
			return errors.New(disabled)
		}
		n.Lock()
		defer n.Unlock()
		if n.cfg.Contacts[k] == nil && n.pairing[k].Token == "" && (protocol != "axiom/1" || n.token == "" || time.Now().After(n.expires)) {
			return errors.New(disabled)
		}
		return nil
	}}
}
func (n *node) best(key string) *route {
	for _, via := range []string{"LAN", "Direct", "Mesh"} {
		if r := n.routes[key][via]; r != nil {
			return r
		}
	}
	return nil
}
func (n *node) state() {
	list := []object{}
	pending := []object{}
	// A heartbeat must not reshuffle the device cards under the user's finger.
	for _, k := range slices.Sorted(maps.Keys(n.cfg.Contacts)) {
		c := n.cfg.Contacts[k]
		d := object{"key": k, "name": c.Name, "access": c.Access, "library": c.Library, "folders": c.Folders, "via": "", "remote": 0}
		if r := n.best(k); r != nil {
			d["via"] = r.via
			d["projectSync"] = r.projectSync
			d["remote"] = r.access
			d["ms"] = r.ms
			d["quiet"] = r.quiet
		}
		list = append(list, d)
	}
	for _, k := range slices.Sorted(maps.Keys(n.pending)) {
		r := n.pending[k]
		pending = append(pending, object{"key": k, "name": r.name})
	}
	// Display only. The discovery loop refreshes these once per round, not
	// once per pong under the registry lock. LAN admission checks stay live.
	if n.addresses == nil {
		n.addresses = localAddresses(n.port)
	}
	n.out(object{"kind": "state", "key": n.key, "settings": n.cfg.Settings, "devices": list, "pending": pending, "peers": n.onlinePeers, "transit": n.transit, "addresses": n.addresses, "inbox": n.inbox})
}
func (n *node) handle(c command) (any, error) {
	n.Lock()
	defer n.Unlock()
	k := c.Key
	switch c.Op {
	case "status":
		n.state()
		return nil, nil
	case "power":
		n.localPower = c.Local
		return nil, nil
	case "configure":
		s := c.Settings
		if !validName(s.Name) || len(s.Peers) > 4096 || !(s.Transit == "always" || s.Transit == "off" || s.Transit == "charging") {
			return nil, errors.New("Проверьте имя и параметры сети")
		}
		if _, e := peerURLs(s); e != nil {
			return nil, e
		}
		if !s.Mesh {
			s.Direct = false
		}
		old := n.cfg.Settings
		n.shutdown()
		n.cfg.Settings = s
		if err := n.start(); err != nil {
			n.cfg.Settings = old
			_ = n.start()
			n.state()
			return nil, err
		}
		if err := n.save(); err != nil {
			n.shutdown()
			n.cfg.Settings = old
			_ = n.start()
			n.state()
			return nil, err
		}
		n.state()
		return nil, nil
	case "allow", "revoke":
		p := n.cfg.Contacts[k]
		if p == nil || c.Access < 0 || c.Access > 2 {
			return nil, errors.New(disabled)
		}
		old := *p
		if c.Op == "revoke" {
			delete(n.cfg.Contacts, k)
		} else {
			p.Access = c.Access
			p.Library = c.Access == 2
			p.Folders = c.Access == 2
		}
		if err := n.save(); err != nil {
			*p = old
			n.cfg.Contacts[k] = p
			return nil, err
		}
		if c.Op == "revoke" {
			delete(n.candidates, k)
			for _, r := range n.routes[k] {
				r.close()
			}
			delete(n.routes, k)
			for id, job := range n.jobs {
				if job.key == k {
					job.cancel()
					delete(n.jobs, id)
				}
			}
		} else {
			for _, r := range n.routes[k] {
				r.queue(frame{Type: "grant", Access: p.Access})
			}
		}
		n.state()
		return nil, nil
	}
	if n.cancel == nil {
		return nil, errors.New("Сначала включите сеть")
	}
	switch c.Op {
	case "reconnect":
		if n.cfg.Contacts[k] == nil {
			return nil, errors.New(disabled)
		}
		if n.best(k) == nil {
			n.reconnect(k, networks())
		}
		return nil, nil
	case "invite":
		n.clearInvite()
		n.token = secret(24)
		n.expires = time.Now().Add(2 * time.Minute)
		b, _ := json.Marshal(invitation{n.key, n.token, localAddresses(n.port)})
		return "axiom2:" + string(b), nil
	case "cancel":
		n.clearInvite()
		n.state()
		return nil, nil
	case "join":
		var i invitation
		if !strings.HasPrefix(c.Code, "axiom2:") || len(c.Code) > 2048 || json.Unmarshal([]byte(c.Code[7:]), &i) != nil || !validKey(i.Key) || i.Key == n.key || len(i.Token) != 48 || len(i.LAN) > 16 {
			return nil, errors.New("Некорректное приглашение")
		}
		if n.cfg.Contacts[i.Key] != nil {
			return nil, errors.New("Устройство уже связано")
		}
		n.pairing[i.Key] = i
		n.connect(i.Key, i.LAN, networks())
		ctx := n.ctx
		time.AfterFunc(125*time.Second, func() {
			n.Lock()
			defer n.Unlock()
			if ctx == n.ctx && n.pairing[i.Key].Token == i.Token {
				delete(n.pairing, i.Key)
				n.warning("Не удалось подключиться. Проверьте сеть и обновите QR-код.")
			}
		})
		return nil, nil
	case "accept":
		r := n.pending[k]
		if r == nil || n.token == "" || time.Now().After(n.expires) {
			return nil, errors.New("Приглашение истекло")
		}
		n.cfg.Contacts[k] = pairedContact(k, r.name, r.lan)
		if err := n.save(); err != nil {
			delete(n.cfg.Contacts, k)
			return nil, err
		}
		delete(n.pending, k)
		n.clearInvite()
		r.queue(frame{Type: "accepted", Name: n.cfg.Settings.Name, LAN: localAddresses(n.port)})
		r.queue(frame{Type: "grant", Access: n.cfg.Contacts[k].Access})
		n.attach(r)
		return nil, nil
	case "send":
		r := n.best(k)
		if r == nil {
			return nil, errors.New("Устройство не в сети")
		}
		// Recheck grants at send time, even for an IPC request originating
		// from before a downgrade/revocation.
		var header struct {
			Kind    string `json:"kind"`
			Command struct {
				Op string `json:"op"`
			} `json:"command"`
			Sync json.RawMessage `json:"sync"`
			View struct {
				Dialogs  []json.RawMessage `json:"dialogs"`
				Models   []json.RawMessage `json:"models"`
				Commands []json.RawMessage `json:"commands"`
			} `json:"view"`
			List []struct {
				Chats []struct {
					File *string `json:"file"`
				} `json:"chats"`
			} `json:"list"`
		}
		if json.Unmarshal(c.Body, &header) != nil {
			return nil, errors.New(disabled)
		}
		if header.Kind == "chunk" || header.Kind == "view" && len(header.Sync) != 0 {
			if p := n.cfg.Contacts[k]; p == nil || p.Access != 2 || !p.Library {
				return nil, errors.New(disabled)
			}
		}
		switch header.Kind {
		case "chunk", "view", "ack":
			access := n.cfg.Contacts[k].Access
			if access < 1 || access < 2 && (len(header.View.Dialogs) != 0 || len(header.View.Models) != 0 || len(header.View.Commands) != 0) {
				return nil, errors.New(disabled)
			}
			if access < 2 {
				for _, p := range header.List {
					for _, chat := range p.Chats {
						if chat.File != nil {
							return nil, errors.New(disabled)
						}
					}
				}
			}
		case "watch":
			if r.access < 1 {
				return nil, errors.New(disabled)
			}
		case "command":
			if r.access < 1 || r.access < 2 && header.Command.Op != "open" {
				return nil, errors.New(disabled)
			}
		default:
			return nil, errors.New(disabled)
		}
		if len(c.Body) > maxPacket-2048 || r.via == "Mesh" && len(c.Body) > meshLimit {
			return nil, errors.New("Слишком большой пакет для этого канала")
		}
		if !r.queue(frame{Type: "packet", Body: c.Body}) {
			return nil, errors.New("Канал перегружен, проверьте соединение")
		}
		return nil, nil
	case "offer", "receive", "cancelTransfer", "applySync":
		return n.transferCommand(c)
	}
	return nil, errors.New("Неизвестная команда")
}
func (n *node) warning(s string) { n.out(object{"kind": "warning", "message": s}) }
func (n *node) clearInvite() {
	n.token = ""
	for k, r := range n.pending {
		r.close()
		delete(n.pending, k)
	}
}
func (n *node) validInvite(token string) bool {
	return n.token != "" && time.Now().Before(n.expires) && subtle.ConstantTimeCompare([]byte(n.token), []byte(token)) == 1
}
func (n *node) shutdown() {
	if n.cancel == nil {
		return
	}
	n.cancel()
	n.cancel = nil
	n.clearInvite()
	for _, rs := range n.routes {
		for _, r := range rs {
			r.close()
		}
	}
	for _, j := range n.jobs {
		j.cancel()
	}
	n.jobs = map[string]*transfer{}
	n.routes = nil
	n.pairing = nil
	n.ctx = nil
	n.wan = ""
	n.onlinePeers = 0
	n.transit = false
	if n.sock != nil {
		n.sock.Close()
	}
	if n.ygg != nil {
		n.ygg.Stop()
	}
	n.ygg = nil
	n.mesh = nil
	n.port = 0
	n.addresses = nil
}
func serve(dir string, in io.Reader, out io.Writer) error {
	var mu sync.Mutex
	emit := func(m object) { mu.Lock(); defer mu.Unlock(); _ = json.NewEncoder(out).Encode(m) }
	n, err := open(dir, emit)
	if err != nil {
		return err
	}
	n.Lock()
	if err = n.start(); err != nil {
		n.warning(err.Error())
	}
	n.state()
	n.Unlock()
	n.inboxCopies()
	defer func() { n.Lock(); n.shutdown(); n.Unlock() }()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 65536), maxPacket+65536)
	for scanner.Scan() {
		var c command
		if json.Unmarshal(scanner.Bytes(), &c) != nil {
			emit(object{"kind": "reply", "id": c.ID, "error": "Некорректная команда Axiom Link"})
			continue
		}
		result, e := n.handle(c)
		m := object{"kind": "reply", "id": c.ID, "result": result}
		if e != nil {
			m["error"] = e.Error()
		}
		emit(m)
	}
	return scanner.Err()
}
func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	if err := serve(os.Args[1], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		_ = json.NewEncoder(os.Stdout).Encode(object{"kind": "warning", "message": err.Error()})
		os.Exit(1)
	}
}
