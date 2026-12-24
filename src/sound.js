/**
 * Tiny synth sound effects for Sticker Flick and AI battles. No audio files are
 * needed. Each effect is a short shaped tone; failures stay silent.
 */
const SOUND_KEY = 'toke-sticker-flick-sound';
const SOUND_EVENT = 'toke-sound-change';

/** The sound switch is shared by Sticker Flick and AI battles on this device. */
export function readSoundSetting() {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function writeSoundSetting(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  } catch {
    /* storage may be unavailable */
  }
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(SOUND_EVENT, { detail: { on: Boolean(on) } }));
    } catch {
      /* events are optional */
    }
  }
}

export function subscribeSoundSetting(listener) {
  if (typeof window === 'undefined') return () => {};
  const handler = (event) => {
    const on = typeof event.detail?.on === 'boolean' ? event.detail.on : readSoundSetting();
    listener(on);
  };
  window.addEventListener(SOUND_EVENT, handler);
  return () => window.removeEventListener(SOUND_EVENT, handler);
}

let audio = null;

function ensure() {
  if (typeof window === 'undefined') return null;
  if (!audio) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try {
      audio = new Ctx();
    } catch {
      return null;
    }
  }
  if (audio.state === 'suspended') audio.resume().catch(() => {});
  return audio;
}

/** Call from a tap or click so the browser lets sounds play. */
export function unlockSound() {
  ensure();
}

function tone(ctx, { from, to = from, dur = 0.1, type = 'sine', gain = 0.06, at = 0 }) {
  const t0 = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t0);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(30, to), t0 + dur);
  amp.gain.setValueAtTime(0.0001, t0);
  amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
  amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(amp).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.03);
}

export function playSound(name, arg = 0) {
  const ctx = ensure();
  if (!ctx) return;
  try {
    switch (name) {
      case 'flick':
        tone(ctx, { from: 420, to: 150, dur: 0.14, type: 'triangle', gain: 0.07 });
        break;
      case 'wall':
        tone(ctx, { from: 190, to: 150, dur: 0.05, type: 'triangle', gain: 0.035 });
        break;
      case 'bumper':
        tone(ctx, { from: 520, to: 240, dur: 0.15, type: 'sine', gain: 0.09 });
        break;
      case 'spin':
        tone(ctx, { from: 820, to: 320, dur: 0.13, type: 'square', gain: 0.04 });
        break;
      case 'boost':
        tone(ctx, { from: 180, to: 760, dur: 0.18, type: 'sawtooth', gain: 0.04 });
        break;
      case 'sticky':
        tone(ctx, { from: 240, to: 80, dur: 0.16, type: 'sine', gain: 0.07 });
        break;
      case 'seed': {
        // Each seed in a combo plays a higher note.
        const f = 520 + Math.min(arg, 6) * 80;
        tone(ctx, { from: f, dur: 0.09, type: 'triangle', gain: 0.07 });
        tone(ctx, { from: f * 1.5, dur: 0.07, type: 'triangle', gain: 0.03, at: 0.04 });
        break;
      }
      case 'golden':
        [660, 880, 1320, 1760].forEach((f, i) => tone(ctx, { from: f, dur: 0.12, type: 'triangle', gain: 0.07, at: i * 0.06 }));
        break;
      case 'warp':
        tone(ctx, { from: 300, to: 1400, dur: 0.14, type: 'sine', gain: 0.06 });
        tone(ctx, { from: 1400, to: 520, dur: 0.16, type: 'sine', gain: 0.05, at: 0.13 });
        break;
      case 'clear':
        [523, 659, 784, 1046].forEach((f, i) => tone(ctx, { from: f, dur: 0.16, type: 'triangle', gain: 0.07, at: i * 0.07 }));
        break;
      case 'move':
        [440, 660, 880].forEach((f, i) => {
          tone(ctx, { from: f, dur: 0.16, type: 'triangle', gain: 0.08, at: i * 0.055 });
          tone(ctx, { from: f * 2, dur: 0.1, type: 'sine', gain: 0.035, at: i * 0.055 });
        });
        break;
      case 'levelup':
        [523, 659, 784, 1046, 1318].forEach((f, i) => {
          tone(ctx, { from: f, dur: 0.18, type: 'triangle', gain: 0.075, at: i * 0.075 });
        });
        break;
      case 'fail':
        [330, 262, 196].forEach((f, i) => tone(ctx, { from: f, dur: 0.18, type: 'triangle', gain: 0.07, at: i * 0.11 }));
        break;
      // Quiet AI battle sounds: a soft thump, a sharper crit, a rising heal
      // chime and a low knock-out fall.
      case 'battle-hit':
        tone(ctx, { from: 210, to: 95, dur: 0.12, type: 'triangle', gain: 0.045 });
        tone(ctx, { from: 480, to: 240, dur: 0.05, type: 'square', gain: 0.012 });
        break;
      case 'battle-crit':
        tone(ctx, { from: 640, to: 150, dur: 0.16, type: 'triangle', gain: 0.055 });
        tone(ctx, { from: 980, to: 460, dur: 0.09, type: 'square', gain: 0.018, at: 0.01 });
        tone(ctx, { from: 130, to: 60, dur: 0.2, type: 'sine', gain: 0.045, at: 0.02 });
        break;
      case 'battle-heal':
        [523, 659, 784].forEach((f, i) => tone(ctx, { from: f, dur: 0.13, type: 'sine', gain: 0.035, at: i * 0.05 }));
        break;
      case 'battle-down':
        tone(ctx, { from: 320, to: 70, dur: 0.3, type: 'triangle', gain: 0.055 });
        tone(ctx, { from: 160, to: 55, dur: 0.36, type: 'sine', gain: 0.04, at: 0.05 });
        break;
      default:
        break;
    }
  } catch {
    /* sound is optional */
  }
}
