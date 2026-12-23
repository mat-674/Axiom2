package main

// No generic file RPC. A user on the source machine selects the project, a
// second user accepts a copy. The mesh never carries an offer or project bytes.
import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"golang.org/x/net/ipv4"
)

const maxArchive int64 = 8 << 30
const chunk = 256 << 10

type offer struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Digest  string `json:"digest"`
	Size    int64  `json:"size"`
	Port    int    `json:"port"`
	History bool   `json:"history"`
	Base    string `json:"base,omitempty"` // original accepted offer, never a path
}
type transfer struct {
	offer
	key, path, project, profile string
	stale                       bool
	preview                     *syncPreview
	updated                     int
	applying, failed            bool
	last                        string
	reported                    time.Time
	recv, accepted, busy, done  bool
	offset                      int64
	ctx                         context.Context
	cancel                      context.CancelFunc
}

type receipt struct {
	Offer   offer  `json:"offer"`
	Key     string `json:"key"`
	Updated int    `json:"updated,omitempty"`
}

// A lost completion ack must not prompt the user again. Retain only bounded
// metadata, not a transfer slot, a partial file or a running context.
func (n *node) rememberReceipt(item receipt) {
	if len(n.completed) >= 256 {
		for id := range n.completed {
			delete(n.completed, id)
			break
		}
	}
	n.completed[item.Offer.ID] = item
}

// Persist only completed, unopened copies. A client can receive a project
// before installing a local engine, then explicitly import it after restart.
// Derive the path from the inbox, never from untrusted metadata.
func (n *node) inboxCopies() {
	entries, err := os.ReadDir(n.inbox)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), "Axiom-") {
			continue
		}
		dir := filepath.Join(n.inbox, entry.Name())
		project := filepath.Join(dir, "project")
		if info, e := os.Lstat(project); e != nil || !info.IsDir() {
			// Rust moves an Android project to the 9p share on first open.
			// Keep the logical inbox path so an interrupted import can retry.
			if runtime.GOOS != "android" || !errors.Is(e, os.ErrNotExist) {
				continue
			}
			marker, err := os.Lstat(filepath.Join(dir, "moved-to-work"))
			if err != nil || !marker.Mode().IsRegular() {
				continue
			}
			target := filepath.Join(filepath.Dir(n.dir), "work", "projects", entry.Name())
			if moved, err := os.Lstat(target); err != nil || !moved.IsDir() {
				continue
			}
		}
		meta := filepath.Join(dir, "received.json")
		if info, e := os.Lstat(meta); e != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
			continue
		}
		var item receipt
		data, e := os.ReadFile(meta)
		if e != nil || json.Unmarshal(data, &item) != nil || !validKey(item.Key) || !validKey(item.Offer.ID) || !validName(item.Offer.Name) {
			continue
		}
		j := &transfer{offer: item.Offer, key: item.Key, path: project, offset: item.Offer.Size, recv: true, accepted: true, done: true}
		n.Lock()
		n.rememberReceipt(item)
		n.Unlock()
		n.progress(j, "Готово")
	}
}
func (n *node) progress(j *transfer, status string) {
	if status == j.last && (j.offset == 0 || time.Since(j.reported) < 150*time.Millisecond && j.offset < j.Size) {
		return
	}
	j.last, j.reported = status, time.Now()
	n.out(object{
		"kind": "transfer", "id": j.ID, "key": j.key, "name": j.Name, "history": j.History,
		"receive": j.recv, "status": status, "size": j.Size, "offset": j.offset,
		"path": j.path, "project": j.project, "profile": j.profile, "sync": j.Base != "",
		"preview": j.preview, "failed": j.failed, "updated": j.updated, "stale": j.stale,
	})
}
func safe(path string) bool {
	if !fs.ValidPath(path) || path == "." || strings.ContainsAny(path, "\\:\x00") || !filepath.IsLocal(filepath.FromSlash(path)) {
		return false
	}
	for _, s := range strings.Split(path, "/") {
		if strings.HasSuffix(s, " ") || strings.HasSuffix(s, ".") || len(s) > 255 {
			return false
		}
	}
	return true
}

// Pi can put unrelated sessions in a single directory. Compare the header
// of the very file we will read, not the directory or the filename. On
// Android the cwd inside the VM is different from the host's 9p path.
func belongsTo(b *os.File, cwd string) bool {
	line, err := bufio.NewReaderSize(b, 256<<10).ReadSlice('\n')
	if err != nil && err != io.EOF {
		return false
	}
	var h struct{ Type, ID, Cwd string }
	if json.Unmarshal(line, &h) != nil || h.Type != "session" || h.ID == "" || cwd == "" {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.FromSlash(h.Cwd), filepath.FromSlash(cwd))
	}
	return h.Cwd == cwd
}

type interruptible struct {
	ctx    context.Context
	reader io.Reader
}

func (r interruptible) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(b)
}

func pack(ctx context.Context, f *os.File, project, history, cwd string) error {
	return packProject(ctx, f, project, history, cwd, false)
}
func packProject(ctx context.Context, f *os.File, project, history, cwd string, syncOnly bool) error {
	z := zip.NewWriter(f)
	var size int64
	count := 0
	for prefix, dir := range map[string]string{"project": project, "sessions": history} {
		if dir == "" {
			continue
		}
		// A new session may not have been written yet.
		root, e := os.OpenRoot(dir)
		if prefix == "sessions" && errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return e
		}
		defer root.Close()
		err := fs.WalkDir(root.FS(), ".", func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if path == "." {
				return nil
			}
			name := strings.ToLower(d.Name())
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			if d.IsDir() {
				if prefix == "sessions" || excludedDir(path, name) || syncOnly && name == ".git" {
					return fs.SkipDir
				}
				return nil
			}
			if !safe(path) {
				return errors.New("Недопустимый путь")
			}
			if prefix == "sessions" && !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			if excludedFile(name) || syncOnly && name == ".git" {
				return nil
			}
			info, e := d.Info()
			if e != nil {
				return e
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			b, e := root.Open(filepath.FromSlash(path))
			if e != nil {
				return e
			}
			defer b.Close()
			actual, e := b.Stat()
			if e != nil || !os.SameFile(info, actual) {
				return errors.New("Файл изменился")
			}
			if prefix == "sessions" {
				if !belongsTo(b, cwd) {
					return nil
				}
				if _, e = b.Seek(0, io.SeekStart); e != nil {
					return e
				}
			}
			count++
			if info.Size() > maxArchive-size || count > 100000 {
				return errors.New("Лимит: 8 ГиБ и 100 000 файлов")
			}
			size += info.Size()
			header := &zip.FileHeader{Name: prefix + "/" + path, Method: zip.Deflate}
			header.SetMode(0600 | info.Mode()&0100)
			out, e := z.CreateHeader(header)
			if e != nil {
				return e
			}
			written, e := io.Copy(out, interruptible{ctx, io.LimitReader(b, info.Size()+1)})
			if e != nil {
				return e
			}
			if written != info.Size() {
				return errors.New("Файл изменился")
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return z.Close()
}
func unpack(ctx context.Context, path, dir string, withHistory bool) error {
	return unpackProject(ctx, path, dir, withHistory, nil)
}
func unpackProject(ctx context.Context, path, dir string, withHistory bool, files fileSet) error {
	z, e := zip.OpenReader(path)
	if e != nil {
		return e
	}
	defer z.Close()
	root, e := os.OpenRoot(dir)
	if e != nil {
		return e
	}
	defer root.Close()
	if e = root.MkdirAll("project", 0700); e != nil {
		return e
	}
	var total uint64
	if len(z.File) > 100000 {
		return errors.New("Слишком много файлов")
	}
	for _, item := range z.File {
		name := item.Name
		history := withHistory && strings.HasPrefix(name, "sessions/") && strings.Count(name, "/") == 1 && strings.HasSuffix(name, ".jsonl")
		if !safe(name) || (!strings.HasPrefix(name, "project/") && !history) || !item.Mode().IsRegular() || item.UncompressedSize64 > uint64(maxArchive)-total {
			return errors.New("Небезопасный архив")
		}
		total += item.UncompressedSize64
		file := strings.TrimPrefix(name, "project/")
		name = filepath.FromSlash(name)
		if e = root.MkdirAll(filepath.Dir(name), 0700); e != nil {
			return e
		}
		src, e := item.Open()
		if e != nil {
			return e
		}
		dst, e := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600|item.Mode()&0100)
		if e != nil {
			src.Close()
			return e
		}
		h := sha256.New()
		n, e := io.Copy(io.MultiWriter(dst, h), interruptible{ctx, io.LimitReader(src, int64(item.UncompressedSize64)+1)})
		src.Close()
		closeErr := dst.Close()
		if e != nil || closeErr != nil || uint64(n) != item.UncompressedSize64 {
			return errors.New("Ошибка распаковки")
		}
		if files != nil && !history && syncPath(file) {
			files[file] = hex.EncodeToString(h.Sum(nil))
		}
	}
	return nil
}
func (n *node) transferCommand(c command) (any, error) {
	if n.cfg.Contacts[c.Key] == nil {
		return nil, errors.New(disabled)
	}
	if c.Op != "offer" {
		j := n.jobs[c.Code]
		if j == nil && c.Op == "cancelTransfer" && n.completed[c.Code].Key == c.Key {
			return nil, nil
		}
		if j == nil || j.key != c.Key {
			return nil, errors.New(disabled)
		}
		if j.applying {
			return nil, errors.New("Изменения уже применяются")
		}
		if c.Op == "applySync" {
			if !j.recv || j.preview == nil || j.preview.Conflicts != 0 || j.ctx.Err() != nil {
				return nil, errors.New("Сначала проверьте изменения")
			}
			j.applying = true
			n.progress(j, "Применяем изменения")
			go n.applySync(j)
			return nil, nil
		}
		if c.Op == "cancelTransfer" {
			if !j.done {
				reason := ""
				if j.preview != nil && j.preview.Conflicts > 0 {
					reason = "conflict"
				} else if j.recv && !j.accepted {
					reason = "declined"
				}
				n.declineTransfer(j, reason)
			}
			j.cancel()
			delete(n.jobs, c.Code)
			return nil, nil
		}
		if !j.recv || j.accepted {
			return nil, errors.New(disabled)
		}
		j.accepted = true
		n.progress(j, "Ожидание LAN")
		n.advanceTransfers()
		return nil, nil
	}
	if r := n.routes[c.Key]["LAN"]; r == nil || address(r.conn.RemoteAddr().String(), true) == nil {
		return nil, errors.New("Для передачи проекта нужна локальная сеть")
	}
	if c.Code != "" && !n.routes[c.Key]["LAN"].projectSync {
		return nil, errors.New("Обновите Axiom2 на втором устройстве")
	}
	if c.Code != "" && (!validKey(c.Code) || c.History != "") {
		return nil, errors.New("Нет исходной копии для синхронизации")
	}
	if !filepath.IsAbs(c.Path) || !validName(c.Name) || len(n.jobs) >= 24 {
		return nil, errors.New("Проверьте проект и список передач")
	}
	ctx, cancel := context.WithCancel(n.ctx)
	j := &transfer{offer: offer{ID: secret(32), Name: c.Name, History: c.History != "", Base: c.Code}, project: c.Cwd, profile: c.Profile, key: c.Key, ctx: ctx, cancel: cancel, busy: true}
	n.jobs[j.ID] = j
	n.progress(j, "Подготовка")
	go func() {
		f, e := os.CreateTemp(n.dir, ".out-")
		if e != nil {
			n.fail(j, e)
			return
		}
		defer os.Remove(f.Name())
		defer f.Close()
		if e = packProject(ctx, f, c.Path, c.History, c.Cwd, j.Base != ""); e != nil {
			n.fail(j, e)
			return
		}
		f.Seek(0, 0)
		hash := sha256.New()
		size, e := io.Copy(hash, interruptible{ctx, f})
		if e != nil || size > maxArchive {
			n.fail(j, errors.New("Ошибка подготовки архива"))
			return
		}
		ln, e := net.ListenTCP("tcp4", &net.TCPAddr{})
		if e != nil {
			n.fail(j, e)
			return
		}
		defer ln.Close()
		context.AfterFunc(ctx, func() { ln.Close() })
		n.Lock()
		if ctx.Err() != nil {
			n.Unlock()
			return
		}
		j.Port = ln.Addr().(*net.TCPAddr).Port
		j.Size = size
		j.Digest = hex.EncodeToString(hash.Sum(nil))
		j.busy = false
		n.progress(j, "Ждём принятия")
		n.advanceTransfers()
		n.Unlock()
		for {
			sock, e := ln.AcceptTCP()
			if e != nil {
				return
			}
			n.serveFile(j, sock, f)
		}
	}()
	return j.ID, nil
}
func (n *node) fail(j *transfer, e error) {
	n.Lock()
	defer n.Unlock()
	if j.ctx.Err() == nil {
		if j.recv {
			// Only bounded reason codes cross the network, never local paths or errors.
			reason := "failed"
			if errors.Is(e, missing) {
				reason = "missing"
			} else if errors.Is(e, localChange) {
				reason = "conflict"
			}
			n.declineTransfer(j, reason)
		}
		j.failed = true
		j.preview = nil
		n.progress(j, e.Error())
		j.cancel()
		delete(n.jobs, j.ID)
	}
}
func (n *node) advanceTransfers() {
	for _, j := range n.jobs {
		if j.busy || j.done || j.ctx.Err() != nil {
			continue
		}
		r := n.routes[j.key]["LAN"]
		var a *net.UDPAddr
		if r != nil {
			a = address(r.conn.RemoteAddr().String(), true)
		}
		if a == nil {
			if !j.recv {
				n.progress(j, "Ожидание LAN")
			}
			continue
		}
		if !j.recv {
			if j.Base != "" && !r.projectSync {
				continue
			}
			if j.last == "Ожидание LAN" {
				n.progress(j, "Ждём принятия")
			}
			copy := j.offer
			r.queue(frame{Type: "offer", Offer: &copy})
		} else if j.accepted {
			j.busy = true
			go n.fetch(j, &net.TCPAddr{IP: a.IP, Port: j.Port})
		}
	}
}

type decline struct{ key, reason string }

func (n *node) declineTransfer(j *transfer, reason string) {
	n.rememberCancel(j.ID, j.key, reason)
	if r := n.routes[j.key]["LAN"]; r != nil && j.Size > 0 {
		copy := j.offer
		r.queue(frame{Type: "cancel", Offer: &copy, Reason: reason})
	}
}

// Retain a bounded set across a LAN outage: a repeated offer must not
// resurrect a declined transfer when its sender comes back online.
func (n *node) rememberCancel(id, key, reason string) {
	if len(n.cancelled) >= 256 {
		for old := range n.cancelled {
			delete(n.cancelled, old)
			break
		}
	}
	n.cancelled[id] = decline{key, reason}
}
func (n *node) transferFrame(r *route, f frame) {
	o := f.Offer
	if o == nil || (o.Base != "" && (!validKey(o.Base) || o.History || o.Base == o.ID)) || !validKey(o.ID) || !validKey(o.Digest) || !validName(o.Name) || o.Port < 1024 || o.Port > 65535 || o.Size <= 0 || o.Size > maxArchive {
		return
	}
	if item, ok := n.completed[o.ID]; ok {
		if f.Type == "offer" && item.Key == r.key && item.Offer == *o {
			r.queue(frame{Type: "received", Offer: o, Updated: item.Updated})
		}
		return
	}
	if old, ok := n.cancelled[o.ID]; f.Type == "offer" && ok && old.key == r.key {
		r.queue(frame{Type: "cancel", Offer: o, Reason: old.reason})
		return
	}
	j := n.jobs[o.ID]
	if j != nil {
		if j.key != r.key || j.offer != *o {
			return
		}
		if f.Type == "cancel" && !j.done && !j.applying {
			n.rememberCancel(j.ID, j.key, "")
			j.cancel()
			delete(n.jobs, o.ID)
			j.failed = true
			j.preview = nil
			status := "Отменено другим устройством"
			if !j.recv {
				switch f.Reason {
				case "missing":
					j.stale = j.Base != ""
					status = "Копия недоступна. Передайте проект заново"
				case "conflict":
					status = "Конфликт на втором устройстве. Сверьте изменения"
				case "declined":
					status = "Получатель отклонил передачу"
				case "failed":
					status = "Ошибка у получателя. Проверьте второе устройство"
				}
			}
			n.progress(j, status)
		} else if f.Type == "received" && !j.recv && j.Size > 0 {
			j.updated = max(0, min(f.Updated, 100000))
			j.offset = j.Size
			n.progress(j, "Готово")
			j.cancel()
			delete(n.jobs, j.ID)
		}
		return
	}
	if f.Type != "offer" || len(n.jobs) >= 24 {
		return
	}
	if o.Base != "" {
		if !r.projectSync {
			return
		}
		for _, other := range n.jobs {
			if other.recv && other.Base == o.Base {
				r.queue(frame{Type: "cancel", Offer: o})
				return
			}
		}
	}
	ctx, cancel := context.WithCancel(n.ctx)
	j = &transfer{offer: *o, key: r.key, recv: true, ctx: ctx, cancel: cancel}
	n.jobs[o.ID] = j
	n.progress(j, "Принять копию?")
}
func (n *node) lan(j *transfer, sock net.Conn) bool {
	n.Lock()
	defer n.Unlock()
	r := n.routes[j.key]["LAN"]
	if j.ctx.Err() != nil || r == nil {
		return false
	}
	a, ok := r.conn.RemoteAddr().(*net.UDPAddr)
	ip := sock.RemoteAddr().(*net.TCPAddr).IP
	local := sock.LocalAddr().(*net.TCPAddr).IP
	return ok && a.Port >= 1024 && ip.Equal(a.IP) && lanSource(ip, local, networks()) != nil
}
func (n *node) serveFile(j *transfer, sock *net.TCPConn, f *os.File) {
	defer sock.Close()
	stop := context.AfterFunc(j.ctx, func() { sock.Close() })
	defer stop()
	if !n.lan(j, sock) || ipv4.NewConn(sock).SetTTL(1) != nil {
		return
	}
	sock.SetDeadline(time.Now().Add(8 * time.Second))
	c := tls.Server(sock, n.tlsConfig(j.key, "axiom-project/1"))
	defer c.Close()
	var offset int64
	if binary.Read(c, binary.BigEndian, &offset) != nil || offset < 0 || offset >= j.Size || offset%chunk != 0 {
		return
	}
	b := make([]byte, chunk)
	for offset < j.Size && n.lan(j, sock) {
		c.SetWriteDeadline(time.Now().Add(15 * time.Second))
		data := b[:min(chunk, j.Size-offset)]
		if _, e := f.ReadAt(data, offset); e != nil {
			return
		}
		digest := sha256.Sum256(data)
		if _, e := c.Write(digest[:]); e != nil {
			return
		}
		if _, e := c.Write(data); e != nil {
			return
		}
		offset += int64(len(data))
		n.Lock()
		j.offset = offset
		if j.ctx.Err() == nil && (offset%(4*chunk) == 0 || offset == j.Size) {
			if offset == j.Size {
				if j.Base != "" {
					n.progress(j, "Ждём проверки изменений")
				} else {
					n.progress(j, "Ждём подтверждения")
				}
			} else {
				n.progress(j, "Отправка · LAN")
			}
		}
		n.Unlock()
	}
}
func (n *node) fetch(j *transfer, a *net.TCPAddr) {
	defer func() {
		n.Lock()
		defer n.Unlock()
		if j.preview != nil {
			return
		}
		j.busy = false
		if !j.done && j.ctx.Err() == nil {
			n.progress(j, "Ожидание LAN")
		}
	}()
	local := lanSource(a.IP, nil, networks())
	if local == nil {
		return
	}
	d := net.Dialer{Timeout: 6 * time.Second, LocalAddr: &net.TCPAddr{IP: local}}
	sock, e := d.DialContext(j.ctx, "tcp4", a.String())
	if e != nil {
		return
	}
	defer sock.Close()
	stop := context.AfterFunc(j.ctx, func() { sock.Close() })
	defer stop()
	if !n.lan(j, sock) || ipv4.NewConn(sock).SetTTL(1) != nil {
		return
	}
	c := tls.Client(sock, n.tlsConfig(j.key, "axiom-project/1"))
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if e = os.MkdirAll(n.inbox, 0700); e != nil {
		n.fail(j, e)
		return
	}
	path := j.path
	if path == "" {
		f, err := os.CreateTemp(n.inbox, ".part-*")
		if err != nil {
			n.fail(j, err)
			return
		}
		path = f.Name()
		f.Close()
		n.Lock()
		j.path = path
		n.Unlock()
		context.AfterFunc(j.ctx, func() { os.Remove(path) })
	}
	f, e := os.OpenFile(path, os.O_RDWR, 0600)
	if e != nil {
		n.fail(j, e)
		return
	}
	defer func() {
		f.Close()
		if j.ctx.Err() != nil {
			os.Remove(path)
		}
	}()
	if binary.Write(c, binary.BigEndian, j.offset) != nil {
		return
	}
	b := make([]byte, chunk)
	for j.offset < j.Size {
		if !n.lan(j, sock) {
			return
		}
		c.SetReadDeadline(time.Now().Add(15 * time.Second))
		var digest [32]byte
		data := b[:min(chunk, j.Size-j.offset)]
		if _, e = io.ReadFull(c, digest[:]); e != nil {
			return
		}
		if _, e = io.ReadFull(c, data); e != nil {
			return
		}
		if sha256.Sum256(data) != digest {
			n.fail(j, errors.New("Повреждён блок"))
			return
		}
		if _, e = f.WriteAt(data, j.offset); e != nil {
			n.fail(j, e)
			return
		}
		n.Lock()
		j.offset += int64(len(data))
		if j.ctx.Err() == nil && (j.offset%(4*chunk) == 0 || j.offset == j.Size) {
			n.progress(j, "Получение · LAN")
		}
		n.Unlock()
	}
	n.Lock()
	if j.ctx.Err() == nil {
		n.progress(j, "Проверяем архив")
	}
	n.Unlock()
	h := sha256.New()
	_, e = io.Copy(h, interruptible{j.ctx, f})
	f.Close()
	if e != nil || hex.EncodeToString(h.Sum(nil)) != j.Digest {
		n.fail(j, errors.New("Контрольная сумма не совпала"))
		return
	}
	dir, e := os.MkdirTemp(n.inbox, "Axiom-*")
	if e != nil {
		n.fail(j, e)
		return
	}
	files := fileSet{}
	if e = unpackProject(j.ctx, path, dir, j.History, files); e != nil || j.ctx.Err() != nil {
		os.RemoveAll(dir)
		if e != nil {
			n.fail(j, e)
		}
		return
	}
	os.Remove(path)
	if j.Base != "" {
		n.prepareSync(j, dir, files)
		return
	}
	item := receipt{Offer: j.offer, Key: j.key}
	if e = n.saveSnapshot(j.ID, snapshot{Key: j.key, Folder: filepath.Base(dir), Files: files}); e != nil {
		os.RemoveAll(dir)
		n.fail(j, e)
		return
	}
	meta, _ := json.Marshal(item)
	if err := os.WriteFile(filepath.Join(dir, "received.json"), meta, 0600); err != nil {
		os.RemoveAll(dir)
		n.fail(j, err)
		return
	}
	n.Lock()
	defer n.Unlock()
	if j.ctx.Err() != nil {
		os.RemoveAll(dir)
		return
	}
	j.path = filepath.Join(dir, "project")
	j.done = true
	n.rememberReceipt(item)
	delete(n.jobs, j.ID)
	j.cancel()
	n.progress(j, "Готово")
	if r := n.routes[j.key]["LAN"]; r != nil {
		r.queue(frame{Type: "received", Offer: &j.offer})
	}
}
