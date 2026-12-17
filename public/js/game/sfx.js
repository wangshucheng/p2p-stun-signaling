const LS_MUTED = 'pummel-p2p.muted';

/**
 * Tiny WebAudio synthesizer — every sound is generated from oscillators, no audio assets needed.
 * The AudioContext is created lazily on the first user gesture (`unlock`) to satisfy autoplay policies.
 */
export class Sfx {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.muted = false;
    this.stats = {}; // play() call counts per sound (handy for debugging / e2e)
    try { this.muted = localStorage.getItem(LS_MUTED) === '1'; } catch { /* storage may be unavailable */ }
  }

  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || (/** @type {any} */ (window)).webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.3;
        this.master.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch { /* audio unavailable: stay silent */ }
  }

  toggleMuted() {
    this.muted = !this.muted;
    try { localStorage.setItem(LS_MUTED, this.muted ? '1' : '0'); } catch { /* ignore */ }
    return this.muted;
  }

  setMuted(muted) {
    this.muted = !!muted;
    try { localStorage.setItem(LS_MUTED, this.muted ? '1' : '0'); } catch { /* ignore */ }
  }

  _blip({ freq = 440, to = 0, type = 'sine', dur = 0.12, gain = 0.35, when = 0 }) {
    const ctx = this.ctx;
    if (!ctx || !this.master || ctx.state === 'closed') return;
    try {
      const t0 = ctx.currentTime + Math.max(0, when);
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (to) osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + Math.min(0.02, dur / 3));
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch { /* ignore scheduling errors */ }
  }

  play(name) {
    this.stats[name] = (this.stats[name] || 0) + 1;
    if (this.muted) return;
    if (!this.ctx) this.unlock();
    if (!this.ctx || this.ctx.state === 'closed') return;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    switch (name) {
      case 'click':
        this._blip({ freq: 660, to: 520, type: 'square', dur: 0.04, gain: 0.1 });
        break;
      case 'dice':
        [520, 660, 600, 760, 650].forEach((f, i) => this._blip({ freq: f, type: 'square', dur: 0.05, gain: 0.18, when: i * 0.055 }));
        break;
      case 'coin':
        this._blip({ freq: 1320, type: 'sine', dur: 0.08, gain: 0.32 });
        this._blip({ freq: 1760, type: 'sine', dur: 0.18, gain: 0.3, when: 0.07 });
        break;
      case 'item':
        this._blip({ freq: 380, to: 920, type: 'triangle', dur: 0.16, gain: 0.28 });
        break;
      case 'buy':
        this._blip({ freq: 700, to: 1100, type: 'triangle', dur: 0.1, gain: 0.26 });
        this._blip({ freq: 1480, type: 'sine', dur: 0.1, gain: 0.24, when: 0.09 });
        break;
      case 'bad':
        this._blip({ freq: 320, to: 110, type: 'sawtooth', dur: 0.28, gain: 0.24 });
        break;
      case 'shield':
        this._blip({ freq: 500, type: 'triangle', dur: 0.06, gain: 0.24 });
        this._blip({ freq: 760, type: 'triangle', dur: 0.14, gain: 0.24, when: 0.05 });
        break;
      case 'warp':
        this._blip({ freq: 300, to: 1200, type: 'sine', dur: 0.16, gain: 0.24 });
        this._blip({ freq: 1200, to: 520, type: 'sine', dur: 0.18, gain: 0.22, when: 0.15 });
        break;
      case 'event':
        this._blip({ freq: 660, type: 'triangle', dur: 0.09, gain: 0.24 });
        this._blip({ freq: 880, type: 'triangle', dur: 0.15, gain: 0.24, when: 0.09 });
        break;
      case 'start':
        [523, 659, 784].forEach((f, i) => this._blip({ freq: f, type: 'triangle', dur: 0.14, gain: 0.26, when: i * 0.09 }));
        break;
      case 'tick':
        this._blip({ freq: 1000, type: 'square', dur: 0.05, gain: 0.16 });
        break;
      case 'result':
        [784, 988, 1175].forEach((f, i) => this._blip({ freq: f, type: 'triangle', dur: 0.16, gain: 0.24, when: i * 0.1 }));
        break;
      case 'win':
        [523, 659, 784, 1047].forEach((f, i) => this._blip({ freq: f, type: 'triangle', dur: 0.24, gain: 0.28, when: i * 0.13 }));
        this._blip({ freq: 1047, type: 'sine', dur: 0.45, gain: 0.22, when: 0.52 });
        this._blip({ freq: 1319, type: 'sine', dur: 0.45, gain: 0.18, when: 0.52 });
        break;
      case 'lose':
        this._blip({ freq: 330, to: 196, type: 'sawtooth', dur: 0.4, gain: 0.18 });
        break;
      default:
        this._blip({ freq: 600, type: 'sine', dur: 0.06, gain: 0.15 });
        break;
    }
  }
}