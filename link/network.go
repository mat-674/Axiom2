package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"time"

	iwt "github.com/Arceliar/ironwood/types"
	"github.com/pion/stun/v3"
	"github.com/quic-go/quic-go"
	"github.com/wlynxg/anet"
	"github.com/yggdrasil-network/yggdrasil-go/src/core"
	"golang.org/x/net/ipv4"
)

// Editable bootstrap candidates, not an Axiom service. Only used after opt-in.
const defaultPeers = `tls://ygg.mkg20001.io:443
tls://dc.txlyre.website:1337
tls://ygg1.mk16.de:1338?key=0000000087ee9949eeab56bd430ee8f324cad55abf3993ed9b9be63ce693e18a`

func peerURLs(s settings) ([]*url.URL, error) {
	var urls []*url.URL
	for _, v := range strings.Fields(s.Peers) {
		u, e := url.Parse(v)
		if e != nil || u.Hostname() == "" || u.Port() == "" || u.User != nil || len(urls) >= 12 || (u.Scheme != "tls" && u.Scheme != "quic" && u.Scheme != "wss") {
			return nil, errors.New("Укажите до 12 пиров tls://, quic:// или wss:// с портом")
		}
		urls = append(urls, u)
	}
	if s.Mesh && len(urls) == 0 {
		return nil, errors.New("Добавьте хотя бы один публичный пир")
	}
	return urls, nil
}
func lanInterface(i net.Interface, android bool) bool {
	if i.Flags&net.FlagUp == 0 || i.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 || i.Flags&net.FlagBroadcast == 0 {
		return false
	}
	name := strings.ToLower(i.Name)
	if strings.HasPrefix(name, "tun") || strings.HasPrefix(name, "tap") || strings.HasPrefix(name, "wg") || strings.Contains(name, "vpn") || strings.Contains(name, "virtual") || strings.Contains(name, "tailscale") || strings.Contains(name, "vethernet") {
		return false
	}
	// Carrier networks can also assign private IPv4 addresses. Fail closed
	// for unknown Android interfaces rather than treating mobile data as LAN.
	if android {
		for _, prefix := range []string{"wlan", "swlan", "wifi", "eth", "usb", "rndis", "ap", "softap", "p2p"} {
			if strings.HasPrefix(name, prefix) {
				return true
			}
		}
		return false
	}
	return true
}
func networks() []*net.IPNet {
	var result []*net.IPNet
	interfaces, _ := anet.Interfaces()
	for _, i := range interfaces {
		if !lanInterface(i, runtime.GOOS == "android") {
			continue
		}
		addrs, _ := anet.InterfaceAddrsByInterface(&i)
		for _, a := range addrs {
			if p, ok := a.(*net.IPNet); ok && p.IP.To4() != nil && p.IP.IsPrivate() {
				ones, _ := p.Mask.Size()
				if ones >= 8 && ones <= 30 {
					result = append(result, p)
				}
			}
		}
	}
	return result
}
func localAddresses(port int) []string {
	if port == 0 {
		return []string{}
	}
	return endpoints(port, networks())
}
func endpoints(port int, nets []*net.IPNet) []string {
	list := []string{}
	if port != 0 {
		for _, p := range nets {
			list = append(list, (&net.UDPAddr{IP: p.IP, Port: port}).String())
			if len(list) == 12 {
				break
			}
		}
	}
	return list
}

// A project socket must actually use a LAN address on the peer's subnet.
// A different interface (e.g. a VPN) can have an overlapping private route.
func lanSource(ip, local net.IP, nets []*net.IPNet) net.IP {
	if ip.To4() == nil || !ip.IsPrivate() {
		return nil
	}
	var source net.IP
	best := -1
	for _, p := range nets {
		if bits, _ := p.Mask.Size(); bits > best && p.Contains(ip) && (local == nil || p.IP.Equal(local)) {
			source, best = p.IP, bits
		}
	}
	return source
}
func onLink(ip net.IP, nets []*net.IPNet) bool {
	return lanSource(ip, nil, nets) != nil
}
func address(value string, lan bool) *net.UDPAddr {
	if lan {
		return endpoint(value, true, networks())
	}
	return endpoint(value, false, nil)
}
func endpoint(value string, lan bool, nets []*net.IPNet) *net.UDPAddr {
	// Never resolve peer-provided service names or hostnames.
	endpoint, e := netip.ParseAddrPort(value)
	if e != nil || !endpoint.Addr().Is4() || endpoint.Port() < 1024 {
		return nil
	}
	a := net.UDPAddrFromAddrPort(endpoint)
	ip := a.IP
	if lan {
		if !onLink(ip, nets) {
			return nil
		}
	} else if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return nil
	}
	return a
}

var quicConfig = &quic.Config{HandshakeIdleTimeout: 5 * time.Second, MaxIdleTimeout: 32 * time.Second, MaxIncomingStreams: 4, MaxIncomingUniStreams: -1, KeepAlivePeriod: 10 * time.Second, DisablePathMTUDiscovery: true}

func (n *node) start() error {
	if !n.cfg.Settings.Enabled {
		return nil
	}
	peers, err := peerURLs(n.cfg.Settings)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	n.ctx = ctx
	n.cancel = cancel
	n.routes = map[string]map[string]*route{}
	n.pending = map[string]*route{}
	n.pairing = map[string]invitation{}
	n.candidates = map[string][]string{}
	n.dialing = map[string]bool{}
	sock, err := net.ListenUDP("udp4", &net.UDPAddr{Port: n.cfg.Port})
	if err != nil {
		sock, err = net.ListenUDP("udp4", nil)
	}
	if err != nil {
		n.shutdown()
		return err
	}
	n.sock = sock
	n.port = sock.LocalAddr().(*net.UDPAddr).Port
	n.addresses = nil
	n.udp = &quic.Transport{Conn: sock}
	if n.cfg.Port != n.port {
		n.cfg.Port = n.port
	}
	if err = n.listen(n.udp, false); err != nil {
		n.shutdown()
		return err
	}
	if n.cfg.Settings.Mesh {
		// Use core directly as QUIC's PacketConn, like yggquic, so all three
		// transports enforce the same mutual TLS admission policy and timeouts.
		y, e := core.New(&n.cert, nil, core.NodeInfoPrivacy(true))
		if e != nil {
			n.shutdown()
			return e
		}
		n.ygg = y
		n.mesh = &quic.Transport{Conn: y}
		if e = n.listen(n.mesh, true); e != nil {
			n.shutdown()
			return e
		}
		go n.maintainPeers(ctx, y, peers)
	}
	if n.cfg.Settings.Direct {
		go n.stun(ctx, n.udp)
	}
	go n.discover(ctx, n.port)
	go n.tick(ctx)
	return nil
}
func (n *node) maintainPeers(ctx context.Context, y *core.Core, peers []*url.URL) {
	i := 0
	active := map[string]*url.URL{}
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		n.Lock()
		if ctx.Err() != nil {
			n.Unlock()
			return
		}
		s := n.cfg.Settings.Transit
		transit := s == "always" || s == "charging" && n.localPower
		count := 1
		if transit {
			count = min(len(peers), 3)
		}
		up := 0
		for _, p := range y.GetPeers() {
			if p.Up {
				up++
			}
		}
		if up == 0 && len(active) > 0 {
			i = (i + 1) % len(peers)
		}
		want := map[string]*url.URL{}
		for j := 0; j < count; j++ {
			p := peers[(i+j)%len(peers)]
			want[p.String()] = p
		}
		for k, p := range active {
			if want[k] == nil {
				_ = y.RemovePeer(p, "")
			}
		}
		for k, p := range want {
			if active[k] == nil {
				_ = y.AddPeer(p, "")
			}
		}
		active = want
		if up != n.onlinePeers || transit != n.transit {
			n.onlinePeers = up
			n.transit = transit
			n.state()
		}
		n.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
func (n *node) listen(t *quic.Transport, mesh bool) error {
	listener, err := t.Listen(n.tlsConfig("", "axiom/1"), quicConfig)
	if err != nil {
		return err
	}
	ctx := n.ctx
	go func() {
		defer t.Close()
		for {
			q, e := listener.Accept(ctx)
			if e != nil {
				return
			}
			go func() {
				deadline, cancel := context.WithTimeout(ctx, 6*time.Second)
				defer cancel()
				stream, e := q.AcceptStream(deadline)
				if e != nil {
					q.CloseWithError(0, "")
					return
				}
				via := "Mesh"
				if !mesh {
					via = "Direct"
					if address(q.RemoteAddr().String(), true) != nil {
						via = "LAN"
					}
				}
				n.runRoute(ctx, q, stream, via, false, "")
			}()
		}
	}()
	return nil
}

const heartbeat = 4 * time.Second

func (n *node) tick(ctx context.Context) {
	tick := time.NewTicker(heartbeat)
	defer tick.Stop()
	for {
		// One OS interface scan for the whole round, outside the registry lock.
		// Transfer sockets still check both addresses independently at use time.
		nets := networks()
		n.Lock()
		if ctx.Err() != nil {
			n.Unlock()
			return
		}
		if n.token != "" && time.Now().After(n.expires) {
			n.clearInvite()
			n.state()
		}
		lan := endpoints(n.port, nets)
		changed := !slices.Equal(n.addresses, lan)
		n.addresses = lan
		now := time.Now()
		for key := range n.cfg.Contacts {
			for _, r := range n.routes[key] {
				if now.Sub(r.seen) > 4*heartbeat || r.via == "LAN" && endpoint(r.conn.RemoteAddr().String(), true, nets) == nil {
					r.close()
					continue
				}
				if r.checkQuiet(now) && n.best(key) == r {
					changed = true
				}
				r.queue(frame{Type: "ping", Time: now.UnixMilli(), WAN: n.wan, LAN: lan})
			}
			n.reconnect(key, nets)
		}
		if changed {
			n.state()
		}
		for key, i := range n.pairing {
			n.connect(key, i.LAN, nets)
		}
		n.advanceTransfers()
		n.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
func (n *node) reconnect(k string, nets []*net.IPNet) {
	if c := n.cfg.Contacts[k]; c != nil && n.routes[k]["LAN"] == nil {
		n.connect(k, slices.Concat(c.LAN, n.candidates[k]), nets)
	}
}

// Give the two ends different first retry times. A brief interruption needn't
// wait for the next four-second discovery round or cause two crossed dials.
func (n *node) retryRoute(ctx context.Context, key string) {
	delay := 400 * time.Millisecond
	if n.key > key {
		delay = 1200 * time.Millisecond
	}
	time.AfterFunc(delay, func() {
		if ctx.Err() != nil {
			return
		}
		nets := networks()
		n.Lock()
		defer n.Unlock()
		if ctx == n.ctx && n.best(key) == nil {
			n.reconnect(key, nets)
		}
	})
}
func (n *node) connect(k string, candidates []string, nets []*net.IPNet) {
	if n.routes[k]["LAN"] != nil {
		return
	}
	for _, v := range candidates {
		if a := endpoint(v, true, nets); a != nil {
			n.dial(k, "LAN", a, n.udp)
		}
	}
	if n.routes[k]["Direct"] != nil {
		return
	}
	if n.mesh != nil && n.routes[k]["Mesh"] == nil {
		b, _ := hex.DecodeString(k)
		n.dial(k, "Mesh", iwt.Addr(b), n.mesh)
	}
}
func (n *node) dial(key, via string, a net.Addr, t *quic.Transport) {
	id := key + a.String()
	if n.dialing[id] {
		return
	}
	n.dialing[id] = true
	ctx := n.ctx
	token := n.pairing[key].Token
	go func() {
		defer func() {
			n.Lock()
			defer n.Unlock()
			if n.ctx == ctx {
				delete(n.dialing, id)
			}
		}()
		d, stop := context.WithTimeout(ctx, 6*time.Second)
		defer stop()
		conn, e := t.Dial(d, a, n.tlsConfig(key, "axiom/1"), quicConfig)
		if e != nil {
			return
		}
		s, e := conn.OpenStreamSync(d)
		if e != nil {
			conn.CloseWithError(0, "")
			return
		}
		n.runRoute(ctx, conn, s, via, true, token)
	}()
}

type frame struct {
	Type        string          `json:"type"`
	Name        string          `json:"name,omitempty"`
	Token       string          `json:"token,omitempty"`
	Access      int             `json:"access,omitempty"`
	LAN         []string        `json:"lan,omitempty"`
	WAN         string          `json:"wan,omitempty"`
	Time        int64           `json:"time,omitempty"`
	Body        json.RawMessage `json:"body,omitempty"`
	Offer       *offer          `json:"offer,omitempty"`
	ProjectSync bool            `json:"projectSync,omitempty"`
	Updated     int             `json:"updated,omitempty"`
	Reason      string          `json:"reason,omitempty"`
}
type route struct {
	key, name, via string
	projectSync    bool
	outgoing       bool
	access         int
	ms             int64
	seen           time.Time
	quiet          bool
	lan            []string
	conn           *quic.Conn
	send           chan frame
}

// Stop showing a stale RTT after two missed heartbeats. This is a hint,
// not a disconnect: QUIC may still deliver the original in-flight bytes.
func (r *route) checkQuiet(now time.Time) bool {
	quiet := now.Sub(r.seen) >= 2*heartbeat
	changed := r.quiet != quiet
	r.quiet = quiet
	if quiet {
		r.ms = 0
	}
	return changed
}

func (r *route) close() { r.conn.CloseWithError(0, "") }
func (r *route) queue(f frame) bool {
	// Packet senders already retry with the same command ID / block hash.
	// Apply backpressure instead of taking down the authenticated stream.
	// Leave two slots for control traffic; never silently lose a grant.
	if f.Type == "packet" && len(r.send) >= cap(r.send)-2 {
		return false
	}
	select {
	case r.send <- f:
		return true
	default:
		if f.Type != "ping" && f.Type != "pong" && f.Type != "packet" {
			r.close()
		}
		return false
	}
}

// A multihomed peer may not advertise the LAN endpoint that actually
// worked. Keep it as a reconnect hint after an authenticated outgoing dial.
// connect still checks the current subnet and the peer's full key each time.
func lanHints(advertised []string, connected string) []string {
	if slices.Contains(advertised, connected) {
		return advertised
	}
	return append([]string{connected}, advertised[:min(len(advertised), 11)]...)
}

func (n *node) attach(r *route) bool {
	if n.routes[r.key] == nil {
		n.routes[r.key] = map[string]*route{}
	}
	if old := n.routes[r.key][r.via]; old != nil {
		// Use the tie-break only for simultaneous crossed dials. After a
		// process restart, the old socket can still look connected until
		// the idle timeout; a fresh authenticated hello supersedes it.
		if old.outgoing != r.outgoing && time.Since(old.seen) < 5*time.Second && r.outgoing != (n.key < r.key) {
			return false
		}
		old.close()
	}
	r.seen = time.Now()
	n.routes[r.key][r.via] = r
	if r.via == "LAN" && r.outgoing {
		r.lan = lanHints(r.lan, r.conn.RemoteAddr().String())
	}
	if len(r.lan) > 0 && !slices.Equal(n.cfg.Contacts[r.key].LAN, r.lan) {
		n.cfg.Contacts[r.key].LAN = r.lan
		_ = n.save()
	}
	n.state()
	return true
}
func (n *node) runRoute(ctx context.Context, q *quic.Conn, s *quic.Stream, via string, outgoing bool, token string) {
	key := peerKey(q.ConnectionState().TLS)
	r := &route{key: key, via: via, outgoing: outgoing, conn: q, send: make(chan frame, 12)}
	defer func() {
		r.close()
		n.Lock()
		defer n.Unlock()
		if n.pending[key] == r {
			delete(n.pending, key)
			n.state()
		}
		if n.routes[key][via] == r {
			delete(n.routes[key], via)
			n.state()
			if ctx == n.ctx && n.best(key) == nil {
				n.retryRoute(ctx, key)
			}
		}
	}()
	n.Lock()
	if ctx.Err() != nil || via == "Direct" && !n.cfg.Settings.Direct || via == "Mesh" && key != q.RemoteAddr().String() {
		n.Unlock()
		return
	}
	me := frame{Type: "hello", Name: n.cfg.Settings.Name, LAN: localAddresses(n.port), Token: token, ProjectSync: true}
	if p := n.cfg.Contacts[key]; p != nil {
		me.Access = p.Access
	}
	n.Unlock()
	go func() {
		enc := json.NewEncoder(s)
		for {
			select {
			case <-q.Context().Done():
				return
			case f := <-r.send:
				_ = s.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if enc.Encode(f) != nil {
					r.close()
					return
				}
			}
		}
	}()
	if outgoing {
		r.queue(me)
	}
	scan := bufio.NewScanner(s)
	limit := maxPacket
	if via == "Mesh" {
		limit = meshLimit + 2048
	}
	scan.Buffer(make([]byte, 8192), limit)
	_ = s.SetReadDeadline(time.Now().Add(8 * time.Second))
	if !scan.Scan() || len(scan.Bytes()) > 8192 {
		return
	}
	var f frame
	if json.Unmarshal(scan.Bytes(), &f) != nil || !validName(f.Name) || len(f.LAN) > 12 || f.Access < 0 || f.Access > 2 {
		return
	}
	r.name = f.Name
	r.projectSync = f.ProjectSync
	r.lan = f.LAN
	r.access = f.Access
	n.Lock()
	if ctx.Err() != nil {
		n.Unlock()
		return
	}
	if peer := n.cfg.Contacts[key]; peer != nil && f.Type == "hello" && token == "" {
		// A grant can change while the initial hello is in flight.
		if !outgoing {
			me.Access = peer.Access
			r.queue(me)
		} else if me.Access != peer.Access {
			r.queue(frame{Type: "grant", Access: peer.Access})
		}
		if !n.attach(r) {
			n.Unlock()
			return
		}
	} else if !outgoing && f.Type == "hello" && n.validInvite(f.Token) && n.cfg.Contacts[key] == nil {
		if n.pending[key] != nil {
			n.Unlock()
			return
		}
		// Never trust the invitation hello. Both ends send a separate grant
		// after saving the contact, including when paired with an older client.
		r.access = 0
		n.pending[key] = r
		n.state()
		r.queue(frame{Type: "pending", Name: me.Name, ProjectSync: true})
	} else if outgoing && token != "" && f.Type == "pending" && n.pairing[key].Token == token {
		n.Unlock()
		_ = s.SetReadDeadline(time.Now().Add(125 * time.Second))
		if !scan.Scan() {
			return
		}
		f = frame{}
		if json.Unmarshal(scan.Bytes(), &f) != nil || f.Type != "accepted" || len(f.LAN) > 12 {
			return
		}
		n.Lock()
		if ctx.Err() != nil || n.pairing[key].Token != token || n.cfg.Contacts[key] != nil {
			n.Unlock()
			return
		}
		delete(n.pairing, key)
		r.lan = f.LAN
		r.access = 0
		n.cfg.Contacts[key] = pairedContact(key, r.name, f.LAN)
		if n.save() != nil {
			delete(n.cfg.Contacts, key)
			n.Unlock()
			return
		}
		r.queue(frame{Type: "grant", Access: n.cfg.Contacts[key].Access})
		n.attach(r)
	} else {
		n.Unlock()
		return
	}
	n.Unlock()
	for {
		_ = s.SetReadDeadline(time.Now().Add(135 * time.Second))
		if !scan.Scan() {
			return
		}
		f = frame{}
		if json.Unmarshal(scan.Bytes(), &f) != nil {
			return
		}
		n.Lock()
		ok := n.receive(r, f)
		n.Unlock()
		if !ok {
			return
		}
	}
}
func (n *node) receive(r *route, f frame) bool {
	k := r.key
	p := n.cfg.Contacts[k]
	if p == nil || n.routes[k][r.via] != r {
		return false
	}
	r.seen = time.Now()
	resumed := r.checkQuiet(r.seen)
	if resumed && f.Type != "pong" && f.Type != "grant" && n.best(k) == r {
		n.state()
	}
	switch f.Type {
	case "ping":
		if len(f.LAN) <= 12 {
			n.candidates[k] = f.LAN
		}
		r.queue(frame{Type: "pong", Time: f.Time})
		if r.via == "Mesh" && n.cfg.Settings.Direct && n.routes[k]["Direct"] == nil && n.routes[k]["LAN"] == nil && n.wan != "" {
			if a := address(f.WAN, false); a != nil {
				n.dial(k, "Direct", a, n.udp)
			}
		}
	case "pong":
		previous := r.ms
		r.ms = max(0, r.seen.UnixMilli()-f.Time)
		if (resumed || previous != r.ms) && n.best(k) == r {
			n.state()
		}
	case "grant":
		if f.Access < 0 || f.Access > 2 {
			return false
		}
		r.access = f.Access
		n.state()
	case "packet":
		var header struct {
			Kind    string `json:"kind"`
			Command struct {
				Op string `json:"op"`
			} `json:"command"`
		}
		if json.Unmarshal(f.Body, &header) != nil {
			return false
		}
		switch header.Kind {
		case "watch":
			if p.Access < 1 {
				return true
			}
		case "command":
			if p.Access < 1 || p.Access < 2 && header.Command.Op != "open" ||
				header.Command.Op == "folder" && (!p.Library || !p.Folders) {
				return true
			}
		case "ack", "view", "chunk":
			if r.access < 1 || header.Kind == "chunk" && r.access < 2 {
				return true
			}
		default:
			return false
		}
		n.out(object{"kind": "message", "key": k, "access": p.Access, "via": r.via, "body": f.Body})
	case "offer", "received", "cancel":
		if r.via != "LAN" || address(r.conn.RemoteAddr().String(), true) == nil {
			return false
		}
		n.transferFrame(r, f)
	default:
		return false
	}
	return true
}

// Discovery is just an untrusted hint. Never broadcast names, long-term keys,
// invitations or project data. Only an authenticated QUIC peer is accepted.
func (n *node) discover(ctx context.Context, port int) {
	group := &net.UDPAddr{IP: net.IPv4(239, 255, 42, 93), Port: 44293}
	sock, e := net.ListenMulticastUDP("udp4", nil, group)
	if e != nil {
		return
	}
	defer sock.Close()
	tx, e := net.ListenUDP("udp4", nil)
	if e != nil {
		return
	}
	defer tx.Close()
	_ = ipv4.NewPacketConn(tx).SetMulticastTTL(1)
	next := time.Time{}
	buf := make([]byte, 48)
	for ctx.Err() == nil {
		if time.Now().After(next) {
			next = time.Now().Add(8 * time.Second)
			tx.WriteToUDP([]byte{0x41, 0x58, 0x32, 1, byte(port >> 8), byte(port)}, group)
		}
		sock.SetReadDeadline(time.Now().Add(time.Second))
		l, a, e := sock.ReadFromUDP(buf)
		if e != nil || l != 6 || string(buf[:4]) != "AX2\x01" || !onLink(a.IP, networks()) {
			continue
		}
		a.Port = int(buf[4])*256 + int(buf[5])
		if a.Port < 1024 {
			continue
		}
		n.Lock()
		if ctx.Err() == nil {
			for k := range n.cfg.Contacts {
				if len(n.candidates[k]) < 12 && !slices.Contains(n.candidates[k], a.String()) {
					n.candidates[k] = append(n.candidates[k], a.String())
				}
			}
		}
		n.Unlock()
	}
}
func (n *node) stun(ctx context.Context, t *quic.Transport) {
	for ctx.Err() == nil {
		a, e := net.ResolveUDPAddr("udp4", "stun.cloudflare.com:3478")
		m, _ := stun.Build(stun.BindingRequest, stun.TransactionID)
		wan := ""
		if e == nil {
			deadline, stop := context.WithTimeout(ctx, 4*time.Second)
			buf := make([]byte, 1500)
			t.WriteTo(m.Raw, a)
			for {
				l, from, err := t.ReadNonQUICPacket(deadline, buf)
				if err != nil {
					break
				}
				if from.String() != a.String() {
					continue
				}
				resp := new(stun.Message)
				if stun.Decode(buf[:l], resp) != nil || resp.TransactionID != m.TransactionID {
					continue
				}
				var mapped stun.XORMappedAddress
				if mapped.GetFrom(resp) == nil {
					wan = (&net.UDPAddr{IP: mapped.IP, Port: mapped.Port}).String()
				}
				break
			}
			stop()
		}
		n.Lock()
		if n.ctx == ctx {
			n.wan = wan
		}
		n.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-time.After(22 * time.Second):
		}
	}
}
