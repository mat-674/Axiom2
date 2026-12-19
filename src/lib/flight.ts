// The paper landscape is never redrawn. Set up one shared clock once, then let
// the browser sample transform/opacity tracks. No simulation or JS frame loop.
const tau = Math.PI * 2;
const { sin, cos } = Math;

// Initial horizontal position, flight time, height, apparent wingspan, bank, seed.
// A family of three, a closer pair and distant laggards, not one sliding picture.
export const flock = [
  [0.22, 32, 0.201, 1.34, -0.4, 17],
  [0.406, 30, 0.173, 1.84, 0.6, 14],
  [0.607, 31, 0.228, 1.31, 0.2, 13],
  [0.66, 33, 0.206, 1.68, -0.8, 24],
  [0.27, 21, 0.258, 2.13, -0.3, 10],
  [0.354, 20.7, 0.256, 4.12, -0.3, 36],
  [0.497, 24.7, 0.238, 3.25, 0.6, 21],
  [0.56, 23.9, 0.257, 2.21, 0.3, 29],
  [0.837, 26.4, 0.192, 1.95, 0.4, 41],
  [-0.074, 16.9, 0.241, 4.79, -0.35, 44],
] as const;

function path(altitude: number, size: number, bank: number, seed: number) {
  const waypoints: Keyframe[] = [];
  for (let i = 0; i <= 120; i++) {
    const t = i / 120;
    const a = seed * 0.71 + t * tau * 1.35;
    const b = seed * 1.8 + t * tau * 3.1;
    const c = seed * 0.3 + t * tau * 4.8;
    const x = -9 + 118 * t + 1.23 * sin(a);
    const y = altitude + (0.025 * sin(a) + 0.014 * cos(b) - 0.007 * sin(c)) * (0.64 + 0.16 * size);
    const roll = bank * 11 + 11 * cos(a) - 9 * sin(b) - 6 * cos(c);
    const depth = 1 + 0.14 * sin(b * 0.51) + 0.09 * sin(a + 0.7);
    waypoints.push({
      transform: `translate(${x.toFixed(3)}cqw,${(y * 100).toFixed(3)}cqh) rotate(${roll.toFixed(2)}deg) scale(${depth.toFixed(3)})`,
    });
  }
  return waypoints;
}

// Between the two- and three-beat bursts, leave the wings extended in a glide.
// A strip has 36 drawn frames. Its reset happens between samples on the same pose.
function beats(seed: number) {
  const frames: Keyframe[] = [];
  let time = 0;
  const still = (t: number) => frames.push({ offset: t, transform: 'translateX(0%)' });
  still(0);
  for (let burst = 0; burst < 4; burst++) {
    time += 0.85 + 1.92 * (0.5 + 0.5 * cos(seed + burst * 1.9));
    const count = 2 + ((seed + burst) % 2);
    for (let i = 0; i < count; i++) {
      frames.push({ offset: time, transform: 'translateX(0%)', easing: 'steps(36,end)' });
      time += 0.42 + 0.135 * (0.5 + 0.5 * sin(seed + burst + i * 0.61));
      frames.push({ offset: time, transform: 'translateX(-100%)' });
      still(time);
    }
  }
  time += 0.65;
  still(time);
  for (const frame of frames) frame.offset = Number(frame.offset) / time;
  return { frames, time };
}

export const pollen = Array.from({ length: 16 }, (_, i) => ({
  left: ((i * 37.36 + 3) % 106) - 8,
  y: 69 + ((i * 19.4) % 34),
  radius: 0.95 + ((i * 37) % 11) * 0.16,
}));

export function flight(root: HTMLElement) {
  const tracks: Animation[] = [];
  const pick = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  function loop(
    node: HTMLElement,
    name: string,
    keys: Keyframe[],
    duration: number,
    phase = 0,
    easing = 'linear',
  ) {
    const animation = node.animate(keys, {
      duration: duration * 1000,
      iterations: Infinity,
      delay: -phase * duration * 1000,
      easing,
    });
    animation.id = 'afterglow:' + name;
    tracks.push(animation);
  }
  function wind(name: string, seconds: number, offset: number, reverse = false) {
    loop(
      pick('.' + name),
      name,
      [
        { transform: reverse ? 'translateX(-50%)' : 'translateX(0%)' },
        { transform: reverse ? 'translateX(0%)' : 'translateX(-50%)' },
      ],
      seconds,
      offset,
    );
  }
  // Each foil contains two identical, edge-matched copies. Only this narrow
  // strip moves; the mountain, forest and grain are printed on fixed plates.
  wind('stratus', 86, 0.126);
  wind('cirrus', 47, 0.45);
  wind('lines', 81, 0.002);
  wind('mist-pass', 117, 0.415, true);
  wind('mist-pine', 79, 0.837, true);
  const orbit: Keyframe[] = [];
  for (let i = 0; i <= 96; i++) {
    const a = (i / 96) * tau;
    orbit.push({
      transform: `translate(${(4.6 * sin(a)).toFixed(3)}cqw,${(1.86 * cos(2 * a) - 0.68 * sin(a)).toFixed(3)}cqh)`,
    });
  }
  loop(pick('.orb'), 'sun', orbit, 158, 0.969);
  loop(
    pick('.bloom'),
    'sunshine',
    [
      { opacity: 0.42, transform: 'scale(.92)' },
      { opacity: 0.83, transform: 'scale(1.04)' },
      { opacity: 0.42, transform: 'scale(.92)' },
    ],
    18.4,
    0.1,
    'ease-in-out',
  );
  loop(
    pick('.sunwash'),
    'light across pass',
    [
      { transform: 'translateX(-16%)', opacity: 0.21 },
      { transform: 'translateX(11%)', opacity: 0.65 },
      { transform: 'translateX(-16%)', opacity: 0.21 },
    ],
    36,
    0.54,
    'ease-in-out',
  );
  root.querySelectorAll<HTMLElement>('.swift').forEach((node, i) => {
    const [start, period, altitude, size, bank, seed] = flock[i];
    loop(node, 'glide ' + i, path(altitude, size, bank, seed), period, (start + 0.09) / 1.18);
    const { frames, time } = beats(seed);
    loop(node.firstElementChild as HTMLElement, 'wing ' + i, frames, time, (seed * 0.1957) % 1);
  });
  root.querySelectorAll<HTMLElement>('.fleck').forEach((node, i) => {
    const distance = 6 + ((i * 7.09) % 11);
    const rise = 9 + ((i * 5.31) % 15);
    const frames: Keyframe[] = [];
    for (let j = 0; j <= 24; j++) {
      const t = j / 24;
      const dx = distance * t + 1.4 * sin(i + tau * t),
        dy = -rise * t + 1.2 * sin(2 * i + tau * t * 1.57);
      const opacity = sin(Math.PI * t) ** 1.5 * (0.61 + 0.28 * cos(i + tau * 2.15 * t));
      frames.push({
        transform: `translate(${dx.toFixed(3)}cqw,${dy.toFixed(3)}cqh) rotate(${i * 32 + t * 115}deg)`,
        opacity,
      });
    }
    loop(node, 'windblown seed ' + i, frames, 8.5 + ((i * 7.37) % 6), (0.127 + i * 0.427) % 1);
  });
  // One brief high-altitude streak, with a long quiet interval between passes.
  loop(
    pick('.meteor'),
    'meteor',
    [
      { offset: 0, transform: 'translate(0,0)', opacity: 0 },
      { offset: 0.009, transform: 'translate(-4.8cqw,1.55cqh)', opacity: 0.88 },
      { offset: 0.019, transform: 'translate(-10cqw,3.3cqh)', opacity: 0.66 },
      { offset: 0.036, transform: 'translate(-19cqw,6.27cqh)', opacity: 0 },
      { offset: 1, transform: 'translate(-19cqw,6.27cqh)', opacity: 0 },
    ],
    31,
    0.817,
  );
  return {
    hold(value: boolean) {
      for (const track of tracks) {
        if (value && track.playState !== 'paused') track.pause();
        if (!value && track.playState === 'paused') track.play();
      }
    },
    dispose() {
      for (const track of tracks) track.cancel();
    },
  };
}
