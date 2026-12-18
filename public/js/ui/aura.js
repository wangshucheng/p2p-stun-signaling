/**
 * Ambient animated backdrop — a single full-screen fragment shader in raw WebGL.
 *
 * Why not three.js: this is a 2D DOM/canvas game, and three.js would add ~600KB of
 * renderer we would only use for a background. ~180 lines of WebGL2 (WebGL1 fallback)
 * gives the same living gradient at zero dependency cost, and the canvas is painted at
 * half resolution, 30fps, paused when the tab is hidden.
 *
 * Cost control is explicit via the FX budget (`?fx=` / chain page → `low`):
 * `off` never starts, `low` paints a single still frame, `full` animates.
 *
 * Failure is always silent: no WebGL / reduced motion / context loss simply leaves the
 * CSS gradient behind (`html.no-webgl`), so nothing else in the UI depends on it.
 */

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `
precision mediump float;
varying vec2 vUv;
uniform float uTime;
uniform vec2 uRes;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.55;
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p *= 2.03;
    a *= 0.55;
  }
  return v;
}

void main() {
  vec2 p = (vUv - 0.5) * vec2(uRes.x / max(uRes.y, 1.0), 1.0);
  float t = uTime * 0.035;
  float n = fbm(p * 1.55 + vec2(t, -t * 0.7));
  float m = fbm(p * 2.30 - vec2(t * 0.8, t * 0.35) + n * 1.6);
  float s = fbm(p * 3.10 + vec2(-t * 0.6, t * 0.9));

  vec3 base = vec3(0.035, 0.045, 0.095);
  vec3 blue = vec3(0.095, 0.165, 0.380);
  vec3 violet = vec3(0.330, 0.115, 0.400);
  vec3 teal = vec3(0.040, 0.290, 0.330);

  vec3 col = mix(base, blue, smoothstep(0.22, 0.86, n));
  col = mix(col, violet, smoothstep(0.44, 0.98, m) * 0.52);
  col = mix(col, teal, smoothstep(0.55, 1.0, s) * 0.38);

  float vignette = smoothstep(1.30, 0.15, length(p));
  col *= 0.42 + 0.58 * vignette;
  col += (hash(vUv * uRes + uTime) - 0.5) * 0.022;
  gl_FragColor = vec4(col, 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/**
 * Starts the ambient shader on `canvas`. Returns a handle with `stop()`.
 * `opts.level` follows the FX budget: `off` does nothing, `low` paints one
 * still frame, `full` (default) animates at 30fps.
 * Safe to call twice: the previous animation loop is stopped first.
 */
export function startAura(canvas, { level = 'full' } = {}) {
  if (!(canvas instanceof HTMLCanvasElement) || typeof window === 'undefined') return { stop() {} };
  if (canvas.__p2pAura) canvas.__p2pAura.stop();
  if (level === 'off') return { stop() {} };

  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // `low` freezes the backdrop: one frame, no rAF loop, no timers competing
  // with the lockstep chain windows on the same tab.
  const animate = level === 'full' && !reduced;
  const attrs = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power', preserveDrawingBuffer: false };
  /** @type {WebGL2RenderingContext | WebGLRenderingContext | null} */
  const gl = /** @type {any} */ (canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs));
  if (!gl) {
    document.documentElement.classList.add('no-webgl');
    return { stop() {} };
  }

  const vert = compile(gl, gl.VERTEX_SHADER, VERT);
  const frag = compile(gl, gl.FRAGMENT_SHADER, FRAG);
  if (!vert || !frag) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    document.documentElement.classList.add('no-webgl');
    return { stop() {} };
  }
  const program = gl.createProgram();
  if (!program) return { stop() {} };
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    document.documentElement.classList.add('no-webgl');
    return { stop() {} };
  }
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const uTime = gl.getUniformLocation(program, 'uTime');
  const uRes = gl.getUniformLocation(program, 'uRes');

  let scale = 0.5;
  let raf = 0;
  let last = 0;
  let stopped = false;
  const start = performance.now();

  const resize = () => {
    const w = Math.max(1, Math.floor(window.innerWidth * scale));
    const h = Math.max(1, Math.floor(window.innerHeight * scale));
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(uRes, w, h);
  };

  const draw = (now) => {
    if (stopped) return;
    raf = 0;
    // 30fps is plenty for a blurred gradient and halves the GPU/battery cost.
    if (now - last < 32) { raf = requestAnimationFrame(draw); return; }
    last = now;
    resize();
    gl.uniform1f(uTime, (now - start) / 1000);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (animate) raf = requestAnimationFrame(draw);
  };

  const onVisibility = () => {
    if (stopped || !animate) return;
    if (document.hidden) {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    } else if (!raf) {
      last = 0;
      raf = requestAnimationFrame(draw);
    }
  };
  const onResize = () => {
    resize();
    // A frozen backdrop still has to follow the viewport.
    if (!animate && !stopped) {
      gl.uniform1f(uTime, (performance.now() - start) / 1000);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  };
  const onLost = (e) => {
    e.preventDefault();
    stop();
    document.documentElement.classList.add('no-webgl');
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('resize', onResize);
    canvas.removeEventListener('webglcontextlost', onLost);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('resize', onResize);
  canvas.addEventListener('webglcontextlost', onLost);

  resize();
  gl.uniform2f(uRes, canvas.width, canvas.height);
  // Reduced motion / `low` budget: paint exactly one frame and never animate.
  last = performance.now() - 32;
  draw(last);

  const handle = { stop };
  canvas.__p2pAura = handle;
  return handle;
}