package main

// A sync is a one-way update of ONE previously accepted LAN copy. Neither the
// sender nor the WebView supplies a destination. Baselines live outside the
// project and the guest mount and survive dismissing the inbox notification.
import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

type fileSet map[string]string

type snapshot struct {
	Key, Folder string
	Files       fileSet
}
type change struct{ name, before, after string }
type syncPreview struct {
	Added         int      `json:"added"`
	Changed       int      `json:"changed"`
	Conflicts     int      `json:"conflicts"`
	Kept          int      `json:"kept"`
	Sample        []string `json:"sample"`
	Destination   string   `json:"destination"`
	base          snapshot
	stage, target string
	changes       []change
}

func excludedDir(path, name string) bool {
	lower := "/" + strings.ToLower(path)
	return strings.HasSuffix(lower, "/.pi/agent") || strings.HasSuffix(lower, "/.pi/sessions") || name == "node_modules" || name == "target" || name == ".venv" || name == ".codegraph" || name == ".ssh" || name == ".aws" || name == ".gnupg" || name == ".azure" || name == ".kube" || strings.HasSuffix(lower, "/.git/hooks")
}
func excludedFile(name string) bool {
	switch name {
	case ".axiom-proxy", "devices.json", "models.json", ".git-credentials", ".env", "auth.json", ".npmrc", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa", "mcp-auth.json", "mcp.json":
		return true
	}
	return strings.HasPrefix(name, ".env.") || strings.HasPrefix(name, ".axiom-sync-") || strings.HasSuffix(name, ".key") || strings.HasSuffix(name, ".pem") || strings.HasSuffix(name, ".pfx") || strings.HasSuffix(name, ".p12") || strings.HasSuffix(name, ".jks") || strings.HasSuffix(name, ".keystore")
}
func syncPath(name string) bool {
	if !safe(name) {
		return false
	}
	path := ""
	for component := range strings.SplitSeq(strings.ToLower(name), "/") {
		path += "/" + component
		if component == ".git" || excludedFile(component) || excludedDir(path, component) {
			return false
		}
	}
	return true
}
func (n *node) saveSnapshot(id string, s snapshot) error {
	dir := filepath.Join(n.dir, "Snapshots")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".new-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, id+".json"))
}

var missing = errors.New("Исходная копия недоступна. Попросите отправить новую копию")

func (n *node) baseline(id, key string) (snapshot, string, error) {
	var s snapshot
	if !validKey(id) {
		return s, "", missing
	}
	f, err := os.Open(filepath.Join(n.dir, "Snapshots", id+".json"))
	if err != nil {
		return s, "", missing
	}
	defer f.Close()
	if json.NewDecoder(f).Decode(&s) != nil || s.Key != key || s.Files == nil || !strings.HasPrefix(s.Folder, "Axiom-") || !safe(s.Folder) || strings.Contains(s.Folder, "/") {
		return s, "", missing
	}
	dir := filepath.Join(n.inbox, s.Folder)
	path := filepath.Join(dir, "project")
	if runtime.GOOS == "android" {
		if m, e := os.Lstat(filepath.Join(dir, "moved-to-work")); e == nil && m.Mode().IsRegular() {
			path = filepath.Join(filepath.Dir(n.dir), "work", "projects", s.Folder)
		}
	}
	// Never follow a replacement symlink or junction (including 9p parents).
	for p := path; p != filepath.Dir(n.dir); p = filepath.Dir(p) {
		m, e := os.Lstat(p)
		if e != nil || !m.IsDir() || p == filepath.Dir(p) {
			return s, "", missing
		}
	}
	return s, path, nil
}

// A missing path is distinct from an empty file. Never follow links within
// the project either: a link could alias an excluded file such as .env.
func existing(ctx context.Context, root *os.Root, name string) (string, error) {
	path := ""
	for part := range strings.SplitSeq(name, "/") {
		path = filepath.Join(path, part)
		m, e := root.Lstat(path)
		if errors.Is(e, os.ErrNotExist) {
			return "", nil
		}
		if e != nil {
			return "", e
		}
		if filepath.ToSlash(path) != name {
			if !m.IsDir() {
				return "", errors.New("Путь занят или содержит ссылку")
			}
			continue
		}
		if !m.Mode().IsRegular() || m.Size() > maxArchive {
			return "", errors.New("Путь занят")
		}
		f, e := root.Open(path)
		if e != nil {
			return "", e
		}
		defer f.Close()
		actual, e := f.Stat()
		if e != nil || !os.SameFile(m, actual) {
			return "", errors.New("Файл изменился")
		}
		h := sha256.New()
		if _, e = io.Copy(h, interruptible{ctx, f}); e != nil {
			return "", e
		}
		return hex.EncodeToString(h.Sum(nil)), nil
	}
	return "", errors.New("Нет пути")
}
func (n *node) compare(ctx context.Context, id, key, stage string, files fileSet) (*syncPreview, error) {
	base, target, err := n.baseline(id, key)
	if err != nil {
		return nil, err
	}
	dest, err := os.OpenRoot(target)
	if err != nil {
		return nil, err
	}
	defer dest.Close()
	p := &syncPreview{base: base, stage: stage, target: target, Destination: target, Sample: []string{}}
	if runtime.GOOS == "android" && filepath.Base(target) == base.Folder {
		p.Destination = "/work/projects/" + base.Folder
	}
	for name := range base.Files {
		if files[name] == "" {
			p.Kept++
		}
	}
	for name, after := range files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		before := base.Files[name]
		if before == after {
			continue
		} // local-only edits are not part of this update
		current, e := existing(ctx, dest, name)
		if e != nil || current != before && current != after {
			if p.Conflicts == 0 {
				p.Sample = nil
			}
			p.Conflicts++
			if len(p.Sample) < 5 {
				p.Sample = append(p.Sample, name)
			}
			continue
		}
		if current == after {
			p.base.Files[name] = after
			continue
		}
		if before == "" {
			p.Added++
		} else {
			p.Changed++
		}
		p.changes = append(p.changes, change{name, before, after})
		if p.Conflicts == 0 && len(p.Sample) < 5 {
			p.Sample = append(p.Sample, name)
		}
	}
	slices.Sort(p.Sample)
	return p, nil
}
func (n *node) prepareSync(j *transfer, dir string, files fileSet) {
	p, e := n.compare(j.ctx, j.Base, j.key, dir, files)
	if e != nil {
		os.RemoveAll(dir)
		n.fail(j, e)
		return
	}
	n.Lock()
	defer n.Unlock()
	if j.ctx.Err() != nil {
		os.RemoveAll(dir)
		return
	}
	context.AfterFunc(j.ctx, func() { os.RemoveAll(dir) })
	j.preview = p
	j.path = ""
	n.progress(j, "Проверьте изменения")
}

var localChange = errors.New("Файлы изменились после проверки. Повторите синхронизацию")

func (n *node) commitSync(ctx context.Context, id, key string, p *syncPreview) error {
	if p.Conflicts != 0 {
		return localChange
	}
	_, target, e := n.baseline(id, key)
	if e != nil || target != p.target {
		return localChange
	}
	dest, e := os.OpenRoot(target)
	if e != nil {
		return e
	}
	defer dest.Close()
	stage, e := os.OpenRoot(filepath.Join(p.stage, "project"))
	if e != nil {
		return e
	}
	defer stage.Close()
	check := func(c change) bool {
		current, e := existing(ctx, dest, c.name)
		return e == nil && current == c.before && ctx.Err() == nil
	}
	for _, c := range p.changes {
		if !check(c) {
			return localChange
		}
	}
	// Replace files individually, not the directory (which may contain Git,
	// credentials, local additions and open Pi sessions). An interrupted sync
	// is retryable: files already equal to the proposal are not conflicts.
	for _, c := range p.changes {
		path := filepath.FromSlash(c.name)
		if e = dest.MkdirAll(filepath.Dir(path), 0700); e != nil {
			return e
		}
		if e = installFile(ctx, stage, dest, c, check); e != nil {
			return e
		}
		p.base.Files[c.name] = c.after
	}
	return n.saveSnapshot(id, p.base)
}
func installFile(ctx context.Context, stage, dest *os.Root, c change, check func(change) bool) error {
	name := filepath.FromSlash(c.name)
	src, e := stage.Open(name)
	if e != nil {
		return e
	}
	defer src.Close()
	info, e := src.Stat()
	if e != nil {
		return e
	}
	tmp := filepath.Join(filepath.Dir(name), ".axiom-sync-"+secret(16))
	f, e := dest.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600|info.Mode()&0100)
	if e != nil {
		return e
	}
	defer dest.Remove(tmp)
	h := sha256.New()
	_, e = io.Copy(io.MultiWriter(f, h), interruptible{ctx, src})
	if ce := f.Close(); e == nil {
		e = ce
	}
	if e != nil {
		return e
	}
	if hex.EncodeToString(h.Sum(nil)) != c.after || !check(c) {
		return localChange
	}
	if c.before == "" {
		return dest.Link(tmp, name)
	}
	return dest.Rename(tmp, name)
}
func (n *node) applySync(j *transfer) {
	if e := n.commitSync(j.ctx, j.Base, j.key, j.preview); e != nil {
		n.fail(j, e)
		return
	}
	n.Lock()
	defer n.Unlock()
	if j.ctx.Err() != nil {
		return
	}
	j.done = true
	j.updated = len(j.preview.changes)
	j.preview = nil
	j.cancel()
	delete(n.jobs, j.ID)
	n.rememberReceipt(receipt{Offer: j.offer, Key: j.key, Updated: j.updated})
	n.progress(j, "Готово")
	if r := n.routes[j.key]["LAN"]; r != nil {
		r.queue(frame{Type: "received", Offer: &j.offer, Updated: j.updated})
	}
}
