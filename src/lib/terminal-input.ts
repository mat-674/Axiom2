// ConPTY Win32 input records: virtual key; scan; character; down; modifiers; repeat.
// A Shift release has no character and changes no key binding. Two records also
// cover back-to-back size events (https://github.com/msys2/msys2-runtime/issues/414).
const resizeGuard = '\x1b[16;42;0;0;0;1_'.repeat(2);
const escapeKey = '\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_';

// After its first Win32 record ConPTY buffers a lone ESC as an unfinished VT
// sequence. Encode Esc and Alt prefixes at the xterm event boundary, never by
// searching inside pasted text or changing a complete CSI/SS3 sequence.
function win32Key(data: string) {
  if (data[0] !== '\x1b' || data.length > 2) return data;
  return escapeKey + (data[1] === '\x1b' ? escapeKey : data.slice(1));
}

type Sink = {
  write: (data: string) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
};

export class TerminalInput {
  gitBashWin32 = false;
  private pending = '';
  private size?: { cols: number; rows: number };
  private guardAfter = 0;
  private writing = false;
  private closed = false;

  push(data: string) {
    if (this.closed) return false;
    const value = this.gitBashWin32 ? win32Key(data) : data;
    if (this.pending.length + value.length > 2 * 1024 * 1024) return false;
    this.pending += value;
    return true;
  }

  resize(cols: number, rows: number) {
    this.size = { cols, rows };
  }

  async flush(sink: Sink) {
    if (this.writing) return;
    this.writing = true;
    try {
      while (!this.closed && (this.size || this.pending)) {
        if (this.size) {
          const { cols, rows } = this.size;
          this.size = undefined;
          await sink.resize(cols, rows);
          // Resize and input use different ConPTY pipes. Give the size record
          // a head start, but only wait if input arrives in the same frame.
          if (this.gitBashWin32) this.guardAfter = performance.now() + 12;
          continue;
        }
        if (this.guardAfter) {
          const delay = this.guardAfter - performance.now();
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          if (this.closed) return;
          // MSYS may consume the next record instead of the resize. Put the
          // releases immediately before input, even if the user waited to type.
          if (this.gitBashWin32) this.pending = resizeGuard + this.pending;
          this.guardAfter = 0;
        }
        // Finish the whole batch before resizing. A paste can span many IPC
        // writes; neither a size change nor a guard belongs inside it.
        let left = this.pending.length;
        while (left && !this.closed) {
          let end = Math.min(left, 16384);
          if (end < left && /[\uD800-\uDBFF]/.test(this.pending[end - 1])) end--;
          const data = this.pending.slice(0, end);
          this.pending = this.pending.slice(end);
          left -= end;
          await sink.write(data);
        }
      }
    } finally {
      this.writing = false;
    }
  }

  close() {
    this.closed = true;
    this.pending = '';
    this.size = undefined;
  }
}
