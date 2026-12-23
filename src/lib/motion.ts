// One short score per state change. Measure at the edges of a DOM update;
// the compositor owns the space between. No clones, frame loop or input cache.
import { tick } from 'svelte';

const reduce = matchMedia('(prefers-reduced-motion: reduce)');
export const phone = matchMedia('(max-width: 720px), (pointer: coarse) and (max-width: 960px)');
const settle = 'cubic-bezier(.19,.81,.21,1)';
const glide = 'cubic-bezier(.33,.04,.16,1)';
const running = new Set<Animation>();

// Only finite UI gestures belong to this set, never the landscape or the birds.
export function settleInterface() {
  for (const track of running) if (track.playState === 'running') track.finish();
}
reduce.addEventListener('change', () => {
  if (reduce.matches) settleInterface();
});

function play(
  node: Element,
  id: string,
  frames: Keyframe[],
  duration: number,
  easing = settle,
  delay = 0,
  pseudoElement: string | null = null,
) {
  if (reduce.matches || !node.isConnected) return;
  const track = node.animate(frames, { duration, easing, delay, fill: 'backwards', pseudoElement });
  track.id = `ui:${id}`;
  // Start the whole gesture on the same document frame, even when a pending
  // compositor start was cancelled by another key press before the next paint.
  const now = document.timeline.currentTime;
  if (now !== null) track.startTime = now;
  running.add(track);
  const release = () => running.delete(track);
  track.finished.then(release, release);
  return track;
}

const translate = (x: number, y: number) => `translate(${x}px,${y}px)`;
const rest = { transform: 'none' };
const visible = { ...rest, opacity: 1 };

// Read the *current* visual position before replacing an unfinished journey.
// A second shortcut can reverse the first without queuing an animation.
function stage(nodes: Iterable<HTMLElement>, id: string, vertical = false) {
  if (reduce.matches) return () => {};
  const boxes = Array.from(nodes, (node) => ({ node, box: node.getBoundingClientRect() }));
  for (const { node } of boxes) {
    for (const a of node.getAnimations()) if (a.id === `ui:${id}`) a.cancel();
  }
  return (duration: number, easing = settle) => {
    for (const { node, box } of boxes) {
      if (!node.isConnected) continue;
      const target = node.getBoundingClientRect();
      if (!target.width) continue;
      if (!box.width) {
        play(node, id, [{ opacity: 0 }, { opacity: 1 }], 170, settle, 65);
        continue;
      }
      const dx = vertical ? 0 : box.left - target.left + (box.width - target.width) / 2;
      const dy = box.top - target.top;
      if (Math.abs(dx) + Math.abs(dy) < 1) continue;
      play(node, id, [{ transform: translate(dx, dy) }, rest], duration, easing);
    }
  };
}

// The empty prompt and the transcript share a single editor. Only the paper
// changes width: counter-scale its controls and the textarea to keep type crisp.
export async function moveDock(form: HTMLElement, leaving: boolean) {
  if (reduce.matches) return;
  const box = form.getBoundingClientRect();
  const section = form.closest('.conversation')!;
  if (leaving) {
    const origin = section.getBoundingClientRect();
    for (const node of section.querySelectorAll<HTMLElement>('h1,.suggestions')) {
      const rect = node.getBoundingClientRect();
      node.style.setProperty('--depart', `${rect.top - origin.top}px`);
      node.style.setProperty('--measure', `${rect.width}px`);
    }
  }
  clearDock(form);
  await tick();
  if (!form.isConnected || section.classList.contains('empty') === leaving) return;
  const target = form.getBoundingClientRect();
  if (!target.width || !box.width) return;
  const dy = box.top - target.top + (box.height - target.height) / 2;
  const scale = box.width / target.width;
  if (Math.abs(dy) < 1 && scale === 1) return;
  return fitPaper(form, scale, dy, leaving ? 430 : 395);
}

function clearDock(form: HTMLElement) {
  for (const a of form.getAnimations({ subtree: true }))
    if (a.id.startsWith('ui:dock') || a.id === 'composer:travel') a.cancel();
}

function fitPaper(form: HTMLElement, scale: number, dy: number, time: number) {
  const track = play(
    form,
    'dock',
    [{ transform: `translateY(${dy}px) scaleX(${scale})` }, rest],
    time,
    glide,
  );
  if (scale === 1) return track;
  // Preserve distances between adjacent controls, not just individual widths.
  const controls = form.querySelector<HTMLElement>('.controls')!;
  const elements = [...form.querySelectorAll<HTMLElement>('#prompt, .controls > :not(.grow, input)')];
  const offsets = elements.map((child) => {
    if (child.id === 'prompt') return child.offsetLeft;
    const right = child.matches('.send,.stop,.mode');
    const center = child.offsetLeft + child.offsetWidth / 2;
    return right ? center - controls.offsetWidth : center;
  });
  elements.forEach((child, k) => {
    const inverse = Array.from({ length: 13 }, (_, i) => {
      const stretch = 1 / (scale + ((1 - scale) * i) / 12);
      return { transform: `translateX(${offsets[k] * (stretch - 1)}px) scaleX(${stretch})` };
    });
    play(child, 'dock-ink', inverse, time, glide);
  });
  return track;
}

export function foldAway(node: HTMLElement) {
  const dy = node.matches('h1') ? -13 : 10;
  return {
    duration: reduce.matches || phone.matches ? 0 : 120,
    css: (t: number, u: number) => `opacity:${t * t * t};transform:translateY(${dy * u}px)`,
  };
}

// Capture only geometry. Pi delivers the actual user row asynchronously, after
// the editor has started moving. Don't hold up the RPC or paint a draft copy.
export function sendFrom(input: HTMLTextAreaElement) {
  if (reduce.matches) return;
  const area = input.closest('.workspace')!;
  const source = input.getBoundingClientRect();
  const first = !!input.closest('.empty');
  const started = performance.now();
  return async () => {
    await tick();
    if (!input.isConnected || input.value || reduce.matches || document.hidden) return;
    const users = area.querySelectorAll<HTMLElement>('.thread:not([inert]) .history .user > div');
    const bubble = users[users.length - 1];
    if (!bubble) return;
    const target = bubble.getBoundingClientRect();
    if (!target.width || target.bottom < 56) return;
    // If the editor has already landed, lift the bubble in place instead.
    if (
      phone.matches ||
      !first ||
      performance.now() - started > 430 ||
      source.height > 66 ||
      target.height > 100 ||
      bubble.querySelector('img,details')
    ) {
      play(
        bubble,
        'reply',
        [{ transform: 'translateY(17px) scale(.989)', opacity: 0 }, visible],
        265,
        settle,
        35,
      );
      return;
    }
    const dx = source.x + 1 - target.x,
      dy = source.y - 12 - target.y;
    // Two off-axis curves: lift out of the editor, then bank into the right margin.
    const curve = Array.from({ length: 25 }, (_, i) => {
      const t = i / 24,
        u = 1 - t;
      return { transform: translate(dx * u * (1 + 0.68 * t), dy * u * (1 - 0.74 * t)) };
    });
    const flight = play(bubble, 'send', curve, 482, 'cubic-bezier(.28,.13,.17,1)');
    if (!flight) return;
    const dock = input.closest('.dock')!;
    dock.classList.add('departing');
    const land = () => dock.classList.remove('departing');
    flight.finished.then(land, land);
  };
}

// On the way home, keep the old, inert reading plate for just the first
// fraction of the ascent. Switching directly to another history is immediate.
export function putAway(node: HTMLElement, returning: () => boolean) {
  if (reduce.matches || !returning()) return { duration: 0 };
  node.style.setProperty('--reading-height', `${node.offsetHeight}px`);
  return {
    duration: 134,
    css: (t: number, u: number) => `opacity:${t * t};transform:translateY(${-15 * u}px)`,
  };
}

// A thread is introduced once, not again on every token or on Markdown commit.
export function readThread(node: HTMLElement, live: boolean) {
  if (live || reduce.matches) return;
  if (phone.matches) {
    play(node, 'thread', [{ transform: 'translateY(6px)', opacity: 0.4 }, visible], 180);
    return;
  }
  const dy = 16;
  const rows = [...node.querySelectorAll<HTMLElement>('.history .measure > *')];
  const end = rows.slice(-7);
  for (const [i, row] of end.entries()) {
    const shift = row.matches('.user') ? 9 : -6;
    play(row, 'thread', [{ transform: translate(shift, dy), opacity: 0 }, visible], 295, settle, 80 + 21 * i);
  }
}

export function revealRow(node: HTMLElement, fresh: boolean) {
  if (fresh) play(node, 'row', [{ transform: 'translateY(9px)', opacity: 0 }, visible], 245);
}

// The paper retracts behind the tool label at the same rate as the rows below.
export function windUp(_node: HTMLElement) {
  // Use one reversible transition. Svelte resumes the existing sheet at its
  // current fraction if the same tool is opened again during the outro.
  return ({ direction }: { direction: 'in' | 'out' | 'both' } = { direction: 'in' }) => ({
    duration: reduce.matches ? 0 : direction === 'in' ? 263 : 192,
    easing: (t: number) => 1 - (1 - t) ** 3,
    css: (t: number) => `transform:translateY(${(t - 1) * 100}%);opacity:${t}`,
  });
}

export async function expandTool(head: HTMLElement) {
  if (reduce.matches || phone.matches) return;
  const row = head.parentElement!;
  const after: HTMLElement[] = [];
  for (let child = row.nextElementSibling; child && after.length < 12; child = child.nextElementSibling) {
    if (child instanceof HTMLElement && child.getBoundingClientRect().top < innerHeight + 380)
      after.push(child);
  }
  const move = stage(after, 'disclosure', true);
  const closing = head.getAttribute('aria-expanded') === 'true';
  await tick();
  move(closing ? 192 : 263, 'cubic-bezier(.333,1,.667,1)');
}

// Carry the existing hover fill from one row to its neighbour; no mousemove
// listener, no extra node and no delay on focus outlines or activation.
export function sweep(group: HTMLElement) {
  let previous: HTMLElement | null = null;
  let track: Animation | undefined;
  const over = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || reduce.matches || !(e.target instanceof Element)) return;
    const next = e.target.closest<HTMLElement>('button:not(.new):enabled');
    if (!next || next === previous || next.parentElement !== group) return;
    const origin = previous?.getBoundingClientRect();
    const effect = track?.effect as KeyframeEffect | null;
    const offset =
      previous && track?.playState === 'running' && effect?.target === previous
        ? new DOMMatrix(getComputedStyle(previous, '::after').transform).m42
        : 0;
    previous = next;
    track?.cancel();
    const y = origin ? origin.top + offset - next.getBoundingClientRect().top : 0;
    track = play(
      next,
      'hover',
      [{ transform: translate(0, y), opacity: origin ? 0.88 : 0 }, visible],
      165,
      settle,
      0,
      '::after',
    );
  };
  const leave = () => {
    previous = null;
    track?.cancel();
  };
  group.addEventListener('pointerover', over);
  group.addEventListener('pointerleave', leave);
  return {
    destroy() {
      leave();
      group.removeEventListener('pointerover', over);
      group.removeEventListener('pointerleave', leave);
    },
  };
}

// A layer of ink travels under the choices. No focus proxy or overlaid text.
// In particular the slash menu retains its actual hit boxes as selection moves.
export function selection(group: HTMLElement, value: unknown) {
  const find = () => group.querySelector<HTMLElement>('.highlight, .current, .chosen, [aria-pressed=true]');
  let previous = find();
  let line: Animation | undefined;
  let last = value;
  return {
    update(next: unknown) {
      if (last === next) return;
      last = next;
      void tick().then(() => {
        const from = previous,
          to = (previous = find());
        if (from === to || !from?.isConnected || !to || reduce.matches) return;
        const a = from.getBoundingClientRect(),
          b = to.getBoundingClientRect();
        if (!a.width || !b.width) return;
        const old = line?.effect as KeyframeEffect | null;
        const matrix =
          old?.target === from && line?.playState === 'running'
            ? new DOMMatrix(getComputedStyle(from, '::before').transform)
            : new DOMMatrix();
        line?.cancel();
        const dx = a.x - b.x + matrix.m41 + (a.width - b.width) / 2;
        const dy = a.y - b.y + matrix.m42 + (a.height - b.height) / 2;
        if (Math.abs(dx) + Math.abs(dy) < 1) return;
        const movement = `${translate(dx, dy)} scaleX(${(a.width * matrix.a) / b.width})`;
        line = play(
          to,
          'selection',
          [{ transform: movement }, rest],
          group.classList.contains('slash-menu') ? 137 : 251,
          settle,
          0,
          '::before',
        );
      });
    },
    destroy() {
      line?.cancel();
    },
  };
}

export function pageTurn(body: HTMLElement, tab: number) {
  let current = tab;
  return {
    update(next: number) {
      if (next === current) return;
      const dx = Math.sign(next - current) * 17;
      current = next;
      if (reduce.matches) return;
      for (const a of body.getAnimations()) if (a.id === 'ui:page') a.cancel();
      play(body, 'page', [{ transform: translate(dx, 0), opacity: 0.12 }, visible], 255);
    },
  };
}

// Keep native modal semantics while active. Focus must be free immediately
// when a skill is inserted, another dialog opens, or the user types a shortcut.
// The anchor is the invoking control, not the last pointer on the screen.
export function portal(dialog: HTMLDialogElement, trigger: Element | null) {
  const anchor = dialog.querySelector('.results')
    ? document.querySelector('.controls .model')
    : trigger?.closest?.('button') || document.querySelector('.bottom button:last-child');
  const rect = phone.matches ? undefined : anchor?.getBoundingClientRect();
  const dx = rect ? rect.left + rect.width / 2 - innerWidth / 2 : 0;
  const dy = rect ? rect.top + rect.height / 2 - innerHeight / 2 : 90;
  const large = dialog.classList.contains('large');
  const factor = large ? 0.083 : 0.165;
  return ({ direction }: { direction: 'in' | 'out' | 'both' } = { direction: 'in' }) => {
    const enter = direction === 'in';
    if (enter) {
      dialog.removeAttribute('aria-hidden');
      if (!dialog.open && dialog.isConnected) dialog.showModal();
    } else {
      dialog.close();
      dialog.setAttribute('aria-hidden', 'true');
    }
    if (phone.matches) return {
      duration: reduce.matches ? 0 : enter ? 295 : 195,
      easing: (t: number) => enter ? 1 - (1 - t) ** 4 : t * t,
      css: (t: number, u: number) => large
        ? `opacity:${t};transform:translateX(${22 * u}px)`
        : `transform:translateY(${100 * u}%)`,
    };
    return {
      duration: reduce.matches ? 0 : enter ? (large ? 335 : 305) : large ? 210 : 184,
      css: (t: number, u: number) => {
        const arc = enter ? u * u * u : u * u;
        return `opacity:${enter ? 1 - u ** 5 : 1 - arc};transform:translate(${dx * arc * factor}px,${dy * arc * factor}px) scale(${1 - arc * factor})`;
      },
    };
  };
}

// A horizontal pull belongs to the drawer; only a sheet's handle owns a
// vertical pull. Leave scrolling, text selection and Android's edges native.
export function swipeAway(node: HTMLElement, close: () => void) {
  const sheet = node instanceof HTMLDialogElement;
  const axis = (event: PointerEvent) => sheet ? event.clientY : -event.clientX;
  const cross = (event: PointerEvent) => sheet ? event.clientX : event.clientY;
  let pointer: number | undefined;
  let start = 0, across = 0, extent = 0, distance = 0;
  let sample = 0, time = 0, speed = 0;
  let recoil: Animation | undefined;
  function down(e: PointerEvent) {
    if (!phone.matches || !e.isPrimary || e.button || node.inert || !(e.target instanceof Element)) return;
    if (sheet ? !e.target.closest('.pull') : e.pointerType === 'mouse' || e.target.closest('input,textarea,select,dialog')) return;
    pointer = e.pointerId;
    start = sample = axis(e);
    across = cross(e);
    time = e.timeStamp;
    extent = distance = speed = 0;
  }
  function move(e: PointerEvent) {
    if (pointer !== e.pointerId) return;
    const pos = axis(e);
    const delta = pos - start;
    if (!extent) {
      const dy = Math.abs(cross(e) - across);
      if (Math.max(Math.abs(delta), dy) < 8) return;
      if (delta < dy * 1.3 || delta <= 0) {
        pointer = undefined;
        return;
      }
      recoil?.cancel();
      extent = sheet ? node.offsetHeight : node.offsetWidth;
      node.setPointerCapture(pointer);
    }
    if (e.timeStamp > time) {
      speed = (pos - sample) / (e.timeStamp - time);
      sample = pos;
      time = e.timeStamp;
    }
    distance = Math.min(extent, Math.max(0, delta));
    if (!reduce.matches) node.style.translate = sheet ? `0 ${distance}px` : `${-distance}px 0`;
  }
  function end(e: PointerEvent) {
    if (pointer !== e.pointerId || (e.type === 'lostpointercapture' && e.target !== node)) return;
    pointer = undefined;
    if (!extent) return;
    const fling = distance > 30 && speed > 0.55 && e.timeStamp - time < 85;
    const dismiss = e.type === 'pointerup' && (fling || distance > Math.min(140, extent * .32));
    const offset = node.style.translate;
    node.style.removeProperty('translate');
    // Hand the remaining trip to Svelte's outro. A cancelled gesture just
    // returns to its origin, with no synthetic click on the row underneath.
    if (dismiss) close();
    if (offset) recoil = play(node, 'pull', [{ translate: offset }, { translate: 'none' }],
      dismiss ? (sheet ? 195 : 155) : 220,
      dismiss ? (sheet ? 'cubic-bezier(.333,0,.667,.333)' : 'cubic-bezier(.333,1,.667,1)') : settle);
  }
  node.addEventListener('pointerdown', down);
  node.addEventListener('pointermove', move);
  node.addEventListener('pointerup', end);
  node.addEventListener('pointercancel', end);
  node.addEventListener('lostpointercapture', end);
  return { destroy() {
    recoil?.cancel();
    node.removeEventListener('pointerdown', down);
    node.removeEventListener('pointermove', move);
    node.removeEventListener('pointerup', end);
    node.removeEventListener('pointercancel', end);
    node.removeEventListener('lostpointercapture', end);
  } };
}

// No geometry reads or movement of the chat underneath the phone menu.
export function menuSlide(node: HTMLElement, enabled: boolean) {
  const shade = node.classList.contains('rail-shade');
  return ({ direction }: { direction: 'in' | 'out' | 'both' } = { direction: 'in' }) => ({
    duration: !enabled || reduce.matches ? 0 : direction === 'out' ? 155 : 230,
    easing: (t: number) => 1 - (1 - t) ** 3,
    css: (t: number, u: number) => shade ? `opacity:${t}` : `transform:translateX(${-100 * u}%)`,
  });
}

// A drawer travels on the same axis as the space it frees. The folded rail is
// retained only for its exit; hit testing and the destination layout switch now.
export function railChange(shell: HTMLElement, closing: boolean, done: () => void) {
  const rail = shell.querySelector<HTMLElement>('.sidebar');
  const sky = shell.querySelector<HTMLElement>('.universe');
  // Crossing from the phone layout mounts the desktop landscape on this tick.
  if (!sky) {
    done();
    return;
  }
  const width = sky.getBoundingClientRect().width;
  const x = rail?.getBoundingClientRect().left;
  const form = shell.querySelector<HTMLElement>('.compose');
  const formWidth = form?.getBoundingClientRect().width;
  const shift = stage(
    shell.querySelectorAll<HTMLElement>(
      'main > .workspace, header > .crumb, header > .title, header > svg, header > .status, header > [aria-label="Переключить тему"], header > [aria-label="MCP и индекс проекта"]',
    ),
    'widen',
  );
  const term = shell.querySelector<HTMLElement>('.terminal:not(.hidden)');
  const chevrons =
    'header > [aria-label="Терминал"],header > [aria-label="Настройки"],header > [aria-label="Раскрыть панель"]';
  const edge = term?.getBoundingClientRect().left;
  void tick().then(() => {
    if (!shell.isConnected || shell.classList.contains('collapsed') !== closing) return;
    const panel = shell.querySelector<HTMLElement>('.sidebar');
    if (!panel || reduce.matches) {
      done();
      return;
    }
    const duration = closing ? 340 : 390;
    const start = x ?? -panel.offsetWidth;
    const end = closing ? -panel.offsetWidth : 0;
    for (const a of panel.getAnimations()) if (a.id === 'ui:rail') a.cancel();
    const track = play(
      panel,
      'rail',
      [{ transform: translate(start, 0) }, { transform: translate(end, 0) }],
      duration,
      glide,
    );
    track?.finished.then(done, () => {});
    shift(duration, glide);
    if (closing)
      for (const button of shell.querySelectorAll(chevrons)) {
        play(button, 'uncover', [{ transform: 'translateX(-4px)', opacity: 0 }, visible], 146, settle, 155);
      }
    if (term && edge !== undefined) {
      for (const a of term.getAnimations()) if (a.id === 'ui:edge') a.cancel();
      const dx = edge - term.getBoundingClientRect().left;
      play(
        term,
        'edge',
        [
          { transform: translate(dx, 0), composite: 'add' },
          { transform: translate(0, 0), composite: 'add' },
        ],
        duration,
        glide,
      );
    }
    if (form && formWidth && !form.getAnimations().some((a) => a.id === 'composer:travel')) {
      clearDock(form);
      const target = form.getBoundingClientRect();
      if (target.width && Math.abs(formWidth - target.width) > 1) {
        fitPaper(form, formWidth / target.width, 0, duration);
      }
    }
    const ratio = width / sky.offsetWidth;
    const sun = sky.querySelector('.sun')!;
    for (const layer of [sun, sky])
      for (const a of layer.getAnimations()) if (a.id === 'ui:horizon') a.cancel();
    play(sky, 'horizon', [{ transform: `scaleX(${ratio})` }, rest], duration, glide);
    const keepRound = Array.from({ length: 13 }, (_, i) => ({
      transform: `scaleX(${1 / (ratio + ((1 - ratio) * i) / 12)})`,
    }));
    play(sun, 'horizon', keepRound, duration, glide);
  });
}

export function drawer(terminal: HTMLElement, open: boolean, full: boolean, done: () => void) {
  const shell = terminal.closest('.shell')!;
  const rect = terminal.getBoundingClientRect();
  const top = rect.width ? rect.top : innerHeight;
  const heading = shell.querySelector('main .workspace h1');
  const titleY = heading?.getBoundingClientRect().top;
  const move = stage(
    shell.querySelectorAll<HTMLElement>('.workspace :is(.dock,.footnote,h1,.start-actions,.intro>p,.last)'),
    'raise',
    true,
  );
  const work = shell.querySelector<HTMLElement>('.workspace')!;
  if (reduce.matches) {
    void tick().then(done);
    return;
  }
  const hadFull = terminal.classList.contains('full');
  if (full && !hadFull) work.style.setProperty('--reserve', `${rect.height}px`);
  terminal.classList.add('lifting');
  const settled = () => {
    terminal.classList.remove('lifting');
    work.style.removeProperty('--reserve');
    done();
  };
  void tick().then(() => {
    if (!terminal.isConnected) return;
    for (const a of terminal.getAnimations()) if (a.id === 'ui:terminal') a.cancel();
    const target = terminal.getBoundingClientRect();
    const distance = top - target.top;
    const duration = open ? 375 : 305;
    const offset = open ? 0 : innerHeight - target.top;
    const motion = play(
      terminal,
      'terminal',
      [{ transform: translate(0, distance) }, { transform: translate(0, offset) }],
      duration,
      glide,
    );
    if (motion) motion.finished.then(settled, () => {});
    else settled();
    if (titleY && heading?.getBoundingClientRect().width && !full) {
      const dy = titleY - heading.getBoundingClientRect().top;
      const haze = shell.querySelector('.haze');
      if (Math.abs(dy) > 1 && haze) play(haze, 'mist', [{ transform: translate(0, dy) }, rest], duration, glide);
    }
    move(duration, glide);
  });
}
