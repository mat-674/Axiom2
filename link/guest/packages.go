//go:build linux && !android

package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

const packageDir = "/opt/axiom-packages"
const agentDir = "/root/.pi/agent"

var packageLock sync.Mutex

// Persist just the package declarations, never settings, API keys or auth.
// npm/ and git/ are bind mounts on the same guest disk as this manifest.
type declarations struct {
	Packages []json.RawMessage `json:"packages"`
}

func readPackages(file string) (declarations, []string, error) {
	var d declarations
	var sources = []string{}
	f, err := os.Open(file)
	if errors.Is(err, os.ErrNotExist) {
		return d, sources, nil
	}
	if err != nil {
		return d, nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil || len(b) == 1<<20 || json.Unmarshal(b, &d) != nil {
		return d, nil, errors.New("Не удалось прочитать список пакетов Pi")
	}
	for _, entry := range d.Packages {
		var source string
		if json.Unmarshal(entry, &source) != nil {
			var item struct{ Source string }
			if json.Unmarshal(entry, &item) == nil {
				source = item.Source
			}
		}
		if source != "" {
			sources = append(sources, source)
		}
	}
	return d, sources, nil
}

func restorePackages() error {
	d, _, err := readPackages(packageDir + "/packages.json")
	if err != nil || len(d.Packages) == 0 {
		return err
	}
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	return writeProfile("settings.json", b)
}

func savePackages(d declarations) error {
	f, err := os.CreateTemp(packageDir, ".packages-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(d)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(packageDir, "packages.json"))
}

// The Android command already applied package_source::normalize/configured.
// Do not accept shell commands, flags, local paths or uninstalled targets.
func packages(action, source string) ([]string, error) {
	if !packageLock.TryLock() {
		return nil, errors.New("Дождитесь завершения операции с пакетом")
	}
	defer packageLock.Unlock()
	const settings = agentDir + "/settings.json"
	_, before, err := readPackages(settings)
	if err != nil || action == "list" {
		return before, err
	}
	if len(source) > 512 || strings.ContainsAny(source, " \t\r\n\x00") ||
		!(strings.HasPrefix(source, "npm:") || strings.HasPrefix(source, "git:github.com/") || strings.HasPrefix(source, "https://github.com/")) ||
		!(action == "install" || (action == "remove" || action == "update") && slices.Contains(before, source)) {
		return nil, errors.New("Проверьте источник и список установленных пакетов")
	}
	cmd := exec.Command("node", "--max-opt=0", "--v8-pool-size=1", "/usr/local/bin/pi", action, source, "--no-approve")
	cmd.Dir = agentDir
	cmd.Env = append(os.Environ(), "PI_SKIP_VERSION_CHECK=1", "GIT_TERMINAL_PROMPT=0", "npm_config_audit=false", "npm_config_fund=false")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Never forward extension output over virtio. Allow time for cold Node under TCG.
	if err = cmd.Start(); err != nil {
		return nil, errors.New("Не удалось запустить менеджер пакетов Pi")
	}
	timer := time.AfterFunc(9*time.Minute, func() { syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	err = cmd.Wait()
	if !timer.Stop() {
		return nil, errors.New("Pi не успел завершить установку. Проверьте сеть и место в Linux")
	}
	if err != nil {
		return nil, errors.New("Pi не изменил пакет. Проверьте источник, доступ к GitHub или npm и место в Linux")
	}
	d, after, err := readPackages(settings)
	if err != nil || slices.Contains(after, source) == (action == "remove") {
		return nil, errors.New("Pi не подтвердил изменение списка пакетов")
	}
	if err = savePackages(d); err != nil {
		return nil, errors.New("Не удалось сохранить список пакетов на диске Linux")
	}
	return after, nil
}
