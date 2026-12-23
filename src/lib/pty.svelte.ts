import { invoke } from '@tauri-apps/api/core';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { TerminalInput } from './terminal-input.ts';
import { errorText } from './types.ts';
import { ws } from './workspace.svelte.ts';

const dark: ITheme = {
  black: '#323745',
  brightBlack: '#a1adbf',
  red: '#ff977e',
  green: '#76e5a5',
  yellow: '#ffc571',
  blue: '#83baff',
  cyan: '#74d5ee',
  magenta: '#e3b1ea',
  white: '#eff3fa',
};
const bright: ITheme = {
  black: '#14181f',
  brightBlack: '#53596b',
  red: '#b8253e',
  brightRed: '#b8253e',
  green: '#116e49',
  brightGreen: '#116e49',
  yellow: '#835d11',
  brightYellow: '#835d11',
  blue: '#183ec7',
  brightBlue: '#183ec7',
  cyan: '#06677c',
  brightCyan: '#06677c',
  magenta: '#7a429e',
  brightMagenta: '#7a429e',
  white: '#363a42',
  brightWhite: '#1f262e',
};
export const shellName: Record<string, string> = {
  powershell: 'PowerShell',
  pwsh: 'PowerShell 7',
  cmd: 'CMD',
  bash: navigator.userAgent.includes('Windows') ? 'Git Bash' : 'Bash',
  zsh: 'Zsh',
  sh: 'sh',
};

export class PtyTab {
  readonly profile = ws.profile;
  readonly runtime = ws.runtime;
  readonly version = ws.runtimes.version;
  readonly project = ws.cwd;
  readonly shell: string;
  readonly label: string;
  cwd = $state('');
  status = $state<'starting' | 'running' | 'ended'>('starting');
  selected = $state(false);
  error = $state('');
  private terminal = new Terminal({
    scrollback: 5000,
    cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    cursorStyle: 'bar',
    cursorWidth: 2,
    lineHeight: 1.16,
    scrollOnUserInput: true,
    theme: dark,
    minimumContrastRatio: 4,
    windowsPty: navigator.userAgent.includes('Windows') ? { backend: 'conpty' } : undefined,
    linkHandler: { activate() {} },
  });
  private fit = new FitAddon();
  private host?: HTMLElement;
  private id?: string;
  private disposed = false;
  private input = new TerminalInput();
  private frame = 0;
  private observer = new ResizeObserver(() => this.resize());

  constructor(shell: string) {
    this.shell = shell;
    this.label = shellName[shell] ?? shell;
  }
  attach(el: HTMLElement) {
    const term = this.terminal;
    this.host = el;
    term.loadAddon(this.fit);
    term.open(el);
    term.attachCustomKeyEventHandler((e) => {
      if (e.ctrlKey && e.code === 'Backquote') return false;
      if (e.ctrlKey && e.code === 'KeyC' && term.hasSelection()) {
        if (e.type === 'keydown') {
          e.preventDefault();
          void navigator.clipboard
            .writeText(term.getSelection())
            .catch(() => ws.notify('Не удалось скопировать выделение'));
        }
        return false;
      }
      return true;
    });
    term.onSelectionChange(() => (this.selected = term.hasSelection()));
    if (this.shell === 'bash' && term.options.windowsPty?.backend === 'conpty') {
      // Only a ConPTY host advertising Win32 input understands key records.
      for (const final of ['h', 'l']) {
        term.parser.registerCsiHandler({ prefix: '?', final }, (params) => {
          if (params.includes(9001)) this.input.gitBashWin32 = final === 'h';
          return false; // Let xterm handle other modes, including bracketed paste.
        });
      }
    }
    term.onData((data) => {
      if (!this.input.push(data)) ws.notify('Слишком большой блок для вставки в терминал');
      else void this.flush();
    });
    term.onResize(() => this.sendSize());
    this.observer.observe(el);
    if (el.clientWidth && el.clientHeight) this.fit.fit();
    void this.open();
  }
  private async open() {
    const term = this.terminal;
    const { cols, rows } = term;
    try {
      const [id, cwd] = await invoke<[string, string]>('terminal_open', {
        shell: this.shell,
        expected: this.project || null,
        profile: this.profile,
        runtime: this.runtime,
        cols,
        rows,
      });
      if (this.disposed) {
        await invoke('terminal_close', { id });
        return;
      }
      this.id = id;
      this.cwd = cwd;
      this.status = 'running';
      if (term.cols !== cols || term.rows !== rows) this.sendSize();
      void this.flush();
      // xterm decodes UTF-8 incrementally (a character or ANSI sequence can span reads).
      while (!this.disposed) {
        const raw = await invoke<ArrayBuffer>('terminal_read', { id });
        const bytes = new Uint8Array(raw);
        if (!bytes.length || this.disposed) break;
        await new Promise<void>((done) => term.write(bytes, done));
      }
    } catch (e) {
      if (!this.disposed) this.error = errorText(e);
    } finally {
      if (!this.disposed) {
        this.closeProcess();
        this.status = 'ended';
        term.options.disableStdin = true;
      }
    }
  }
  private async flush() {
    const id = this.id;
    if (!id) return;
    try {
      await this.input.flush({
        write: (data) => invoke('terminal_write', { id, data }),
        resize: (cols, rows) => invoke<void>('terminal_resize', { id, cols, rows }).catch(() => {}),
      });
    } catch (e) {
      if (!this.disposed && this.id) this.error = errorText(e);
    }
  }
  private sendSize() {
    if (!this.id) return;
    this.input.resize(this.terminal.cols, this.terminal.rows);
    void this.flush();
  }
  resize() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      if (this.host?.clientWidth && this.host.clientHeight) this.fit.fit();
    });
  }
  appearance(light: boolean, fontFamily: string, fontSize: number) {
    const sheet = getComputedStyle(this.host ?? document.querySelector('.shell') ?? document.documentElement);
    const theme = {
      ...(light ? bright : dark),
      background: sheet.getPropertyValue('--terminal-paper').trim(),
      foreground: sheet.getPropertyValue('--terminal-ink').trim(),
      cursor: sheet.getPropertyValue('--terminal-cursor').trim(),
      selectionBackground: sheet.getPropertyValue('--terminal-selection').trim(),
    };
    this.terminal.options = { theme, fontFamily, fontSize };
    this.resize();
  }
  focus() {
    if (this.disposed || !this.host) return;
    this.resize();
    this.terminal.focus();
  }
  sendKey(data: string) {
    if (this.disposed || this.status !== 'running') return;
    this.terminal.input(data, true);
    this.focus();
  }
  selection() {
    return this.terminal.getSelection();
  }
  private closeProcess() {
    if (this.id) void invoke('terminal_close', { id: this.id }).catch(() => {});
    this.id = undefined;
    this.input.close();
  }
  dispose() {
    this.disposed = true;
    this.closeProcess();
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.host = undefined;
    this.terminal.dispose();
  }
}
