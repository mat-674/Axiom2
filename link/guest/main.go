// The Alpine guest has a single private, non-networked virtio serial port.
// A process id is scoped to this boot; no shell is used to launch Pi.
//go:build linux && !android

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

type request struct {
	Op, ID, Project, File, Data, Proxy string
	Action, Source                     string
	Record                             json.RawMessage
	Models, Auth                       json.RawMessage
	Rows, Cols                         uint16
}
type process struct {
	cmd      *exec.Cmd
	input    io.WriteCloser
	terminal *os.File
}
type output map[string]any

var mu, send sync.Mutex
var workers = map[string]*process{}
var port *os.File

func emit(o output) {
	send.Lock()
	defer send.Unlock()
	if json.NewEncoder(port).Encode(o) != nil {
		syscall.Sync()
		os.Exit(1)
	}
}
func safe(s string) bool {
	return s != "" && len(s) <= 160 && s != "." && s != ".." && !strings.ContainsAny(s, "/\\\x00\n\r")
}
func size(r request) *pty.Winsize {
	return &pty.Winsize{Rows: min(500, max(2, r.Rows)), Cols: min(800, max(2, r.Cols))}
}
func (p *process) stop() {
	p.input.Close()
	syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
	time.AfterFunc(1500*time.Millisecond, func() {
		mu.Lock()
		defer mu.Unlock()
		for _, w := range workers {
			if w == p {
				syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
			}
		}
	})
}

// Atomically publish each profile file: another live Pi may read it as we
// open a parallel chat. Never follow a symlink at the destination.
func writeProfile(name string, data []byte) error {
	f, err := os.CreateTemp(agentDir, ".new-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(agentDir, name))
}
func publishProviders(r request) error {
	for name, data := range map[string]json.RawMessage{"auth.json": r.Auth, "models.json": r.Models} {
		if len(data) > 0 {
			if e := writeProfile(name, data); e != nil {
				return e
			}
		}
	}
	return nil
}
func start(r request) error {
	if !safe(r.Project) || !safe(r.ID) {
		return fmt.Errorf("invalid project")
	}
	cwd := "/work/projects/" + r.Project
	dir := "/work/history/" + r.Project
	for _, path := range []string{cwd, dir, "/root/.pi/agent"} {
		if e := os.MkdirAll(path, 0700); e != nil {
			return e
		}
	}
	var cmd *exec.Cmd
	if r.Op == "term" {
		cmd = exec.Command("/bin/bash", "-i")
	} else {
		if e := publishProviders(r); e != nil {
			return e
		}
		args := []string{"--mode", "rpc", "--session-dir", dir}
		if r.File != "" {
			if !safe(r.File) || !strings.HasSuffix(r.File, ".jsonl") {
				return fmt.Errorf("invalid session")
			}
			args = append(args, "--session", filepath.Join(dir, r.File))
		}
		// TCG otherwise translates V8's optimizing compiler and the code it
		// generates on every cold start. Keep WebAssembly available to Pi.
		cmd = exec.Command("node", append([]string{"--max-opt=0", "--v8-pool-size=1", "/usr/local/bin/pi"}, args...)...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	}
	cmd.Dir = cwd
	// With security_model=none, the Linux guest sees Android's app UID on
	// the 9p workspace. Trust only the project the user chose, not all repos.
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "HOME=/root", "LANG=C.UTF-8", "PI_SKIP_VERSION_CHECK=1",
		"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0="+cwd)
	if r.Op == "start" {
		if err := writeProfile(".axiom-proxy", []byte(r.Proxy)); err != nil {
			return err
		}
		cmd.Env = append(cmd.Env, "AXIOM2_PROXY_FILE="+agentDir+"/.axiom-proxy")
	}
	mu.Lock()
	defer mu.Unlock()
	if workers[r.ID] != nil || len(workers) >= 12 {
		return fmt.Errorf("process limit")
	}
	p := &process{cmd: cmd}
	var out io.ReadCloser
	var err error
	if r.Op == "term" {
		p.terminal, err = pty.StartWithSize(cmd, size(r))
		out = p.terminal
		p.input = p.terminal
	} else {
		cmd.Stderr = os.Stderr
		p.input, err = cmd.StdinPipe()
		if err == nil {
			out, err = cmd.StdoutPipe()
		}
		if err == nil {
			err = cmd.Start()
		}
	}
	if err != nil {
		return err
	}
	workers[r.ID] = p
	go func() {
		if p.terminal != nil {
			buf := make([]byte, 8192)
			for {
				n, e := out.Read(buf)
				if n > 0 {
					emit(output{"id": r.ID, "bytes": buf[:n]})
				}
				if e != nil {
					break
				}
			}
		} else {
			scan := bufio.NewScanner(out)
			scan.Buffer(make([]byte, 65536), 64<<20)
			for scan.Scan() {
				if json.Valid(scan.Bytes()) {
					emit(output{"id": r.ID, "event": json.RawMessage(scan.Bytes())})
				}
			}
		}
		out.Close()
		p.input.Close()
		end := output{"id": r.ID, "end": true}
		if err := cmd.Wait(); err != nil && p.terminal == nil {
			// Only report the exit status, never stderr from user extensions.
			end["error"] = err.Error()
		}
		mu.Lock()
		delete(workers, r.ID)
		mu.Unlock()
		emit(end)
	}()
	return nil
}
func handle(r request) error {
	if r.Op == "packages" {
		// npm must not block chat RPC, PTYs, cancellation or shutdown.
		go func() {
			list, err := packages(r.Action, r.Source)
			result := output{"id": r.ID, "packages": list}
			if err != nil {
				result["error"] = err.Error()
			}
			emit(result)
		}()
		return nil
	}
	if r.Op == "start" || r.Op == "term" {
		return start(r)
	}
	mu.Lock()
	p := workers[r.ID]
	mu.Unlock()
	if p == nil {
		return fmt.Errorf("process closed")
	}
	switch r.Op {
	case "stop":
		p.stop()
	case "resize":
		if p.terminal != nil {
			return pty.Setsize(p.terminal, size(r))
		}
	case "write":
		if p.terminal != nil {
			_, e := io.WriteString(p.input, r.Data)
			return e
		}
	case "providers", "proxy":
		if r.Op == "providers" {
			if err := publishProviders(r); err != nil {
				return err
			}
		} else if err := writeProfile(".axiom-proxy", []byte(r.Proxy)); err != nil {
			return err
		}
		fallthrough
	case "send":
		if p.terminal == nil && len(r.Record) > 0 {
			_, e := p.input.Write(append(r.Record, '\n'))
			return e
		}
	}
	return nil
}

// Count completed installs, not download requests or elapsed time. apk prints
// (n/total) before each install; npm --timing reports each completed reifyNode.
func install(stage string, total int, cmd *exec.Cmd) error {
	done := 0
	report := func() { emit(output{"status": stage, "done": done, "total": total}) }
	report()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err = cmd.Start(); err != nil {
		return err
	}
	scan := bufio.NewScanner(out)
	for scan.Scan() {
		line := scan.Text()
		if stage == "apk" {
			var n, count int
			if _, err := fmt.Sscanf(line, "(%d/%d)", &n, &count); err == nil && n > 0 && n <= count {
				done, total = n-1, count
				report()
			}
		} else if strings.Contains(line, "timing reifyNode:node_modules/") && done < total {
			done++
			report()
		}
		if !strings.Contains(line, "npm timing ") {
			fmt.Println(line)
		}
	}
	out.Close()
	if err = cmd.Wait(); err != nil {
		return err
	}
	return scan.Err()
}

func main() {
	var e error
	port, e = os.OpenFile("/dev/axiom", os.O_RDWR, 0)
	if e != nil {
		panic(e)
	}
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "apk":
			e = install("apk", 0, exec.Command("apk", "add", "--no-cache", "--no-progress", "ca-certificates", "nodejs", "npm", "git", "bash", "openssh-client", "python3", "ripgrep", "fd", "curl", "jq"))
		case "npm":
			count, _ := strconv.Atoi(os.Args[2])
			// Limit concurrent TLS handshakes under TCG. Reuse verified tarballs
			// left by an interrupted install rather than revalidating all 122.
			cmd := exec.Command("npm", "ci", "--timing", "--no-audit", "--no-fund", "--ignore-scripts",
				"--prefer-offline", "--maxsockets=4", "--fetch-retries=3", "--fetch-timeout=90000",
				"--fetch-retry-mintimeout=2000", "--fetch-retry-maxtimeout=10000", "--cache=/opt/axiom-pi/.npm")
			cmd.Dir = "/opt/axiom-pi"
			e = install("npm", count, cmd)
		default:
			emit(output{"status": os.Args[1]})
		}
		if e != nil {
			fmt.Println(e)
			os.Exit(1)
		}
		return
	}
	if err := restorePackages(); err != nil {
		emit(output{"status": "Не удалось восстановить пакеты Pi в Linux"})
		os.Exit(1)
	}
	emit(output{"status": "ready"})
	scan := bufio.NewScanner(port)
	scan.Buffer(make([]byte, 65536), 40<<20)
	for scan.Scan() {
		var r request
		if json.Unmarshal(scan.Bytes(), &r) != nil {
			continue
		}
		if r.Op == "shutdown" {
			break
		}
		if e := handle(r); e != nil {
			emit(output{"id": r.ID, "end": true, "error": e.Error()})
		}
	}
	mu.Lock()
	for _, p := range workers {
		p.stop()
	}
	mu.Unlock()
	syscall.Sync()
}
