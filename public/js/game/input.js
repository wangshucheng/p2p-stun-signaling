const KEYMAPS = [
  { left: ['KeyA'], right: ['KeyD'], up: ['KeyW'], down: ['KeyS'], action: ['Space'] },
  { left: ['ArrowLeft'], right: ['ArrowRight'], up: ['ArrowUp'], down: ['ArrowDown'], action: ['Enter', 'NumpadEnter'] },
  { left: ['KeyJ'], right: ['KeyL'], up: ['KeyI'], down: ['KeyK'], action: ['KeyU'] },
  { left: ['Numpad4', 'KeyF'], right: ['Numpad6', 'KeyH'], up: ['Numpad8', 'KeyT'], down: ['Numpad5', 'KeyG'], action: ['Numpad0', 'KeyR'] },
];

export const SCHEME_LABELS = [
  'WASD 移动 / 空格 确认',
  '方向键 移动 / 回车 确认',
  'IJKL 移动 / U 确认',
  '小键盘 4/6/8/5 移动 / 0 确认（或 TFGH + R）',
];

const GAME_CODES = new Set(KEYMAPS.flatMap((m) => Object.values(m).flat()));
const BLANK = Object.freeze({ left: false, right: false, up: false, down: false, action: false });

export class InputManager {
  constructor() {
    this.down = new Set();
    this.enabled = false;
    this._onDown = (e) => {
      if (this.enabled && GAME_CODES.has(e.code)) e.preventDefault();
      this.down.add(e.code);
    };
    this._onUp = (e) => { this.down.delete(e.code); };
    this._onBlur = () => { this.down.clear(); };
    window.addEventListener('keydown', this._onDown);
    window.addEventListener('keyup', this._onUp);
    window.addEventListener('blur', this._onBlur);
  }

  setEnabled(v) { this.enabled = !!v; if (!v) this.down.clear(); }

  /** Virtual on-screen key (mobile touch controls), mapped to the same key codes as the keyboard. */
  pressVirtual(code) { if (code) this.down.add(code); }

  releaseVirtual(code) { if (code) this.down.delete(code); }

  any(codes) {
    for (const c of codes) if (this.down.has(c)) return true;
    return false;
  }

  /** Returns a normalized input snapshot for local control scheme `idx`. */
  inputFor(idx) {
    const map = KEYMAPS[((idx % 4) + 4) % 4];
    if (!map) return { ...BLANK };
    return {
      left: this.any(map.left),
      right: this.any(map.right),
      up: this.any(map.up),
      down: this.any(map.down),
      action: this.any(map.action),
    };
  }
}