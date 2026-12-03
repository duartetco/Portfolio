/*
  Orb do assistente — motor partilhado.

  const orb = createOrb(document.getElementById("orb"), { ...settings });
    orb.speak(true|false)   liga/desliga a fala simulada (também com clique / Enter / Espaço)
    orb.setLevel(0..1|null) nível manual; null volta ao modo normal
    orb.connect(el|stream)  segue a amplitude de um <audio>/<video> ou MediaStream (microfone)
    orb.disconnect()
    orb.update({ ... })     muda settings em tempo real
    orb.level               nível atual (0–1)

  Dois estilos: "liquid" (WebGL: cores que fluem e borda que ondula) e o orb CSS suave,
  usado quando liquid = false ou quando não há WebGL.
*/
(function () {
  const DEFAULTS = {
    // Aspeto
    size: null,            // px; null = tamanho do CSS
    blur: .09,             // suavidade das manchas de cor
    orange: "#ec6a3c", peach: "#f3955a", yellow: "#f7d46a", warm: "#f8cf74", cream: "#fdf7ea",

    // Líquido
    liquid: true,          // usar o estilo líquido (WebGL)
    flow: .35,             // quanto o líquido distorce as cores
    waveScale: 1.6,        // tamanho das ondas (mais alto = ondas mais pequenas)
    wobble: .25,           // ondulação da borda em repouso
    wobbleTalk: 1,         // ondulação extra da borda ao falar
    clouds: .35,            // textura de nuvem/fumo dentro do orb (0–1)
    shadow: 1,             // intensidade da sombra (0 em fundos escuros)
    shadowColor: "#d6783c",

    // Fala simulada
    sylMin: 110, sylMax: 280,         // duração de cada sílaba (ms)
    ampMin: .35,                      // força mínima de cada sílaba (máx. = 1)
    phraseMin: 1200, phraseMax: 4000, // duração de cada frase (ms)
    pauseMin: 250, pauseMax: 900,     // pausa entre frases (ms)

    // Resposta à voz
    attack: .45,       // rapidez a subir (0–1)
    release: .12,      // rapidez a descer (0–1)
    gain: 4,           // sensibilidade ao áudio real
    speedBoost: 3.5,   // quanto acelera a agitação das cores
    scaleAmt: .045,    // quanto cresce o orb
    haloAmt: .9,       // intensidade do halo
    growMul: 1,        // multiplicador do crescimento das manchas
    pushMul: 1,        // multiplicador do deslocamento das manchas
    creamGlow: .08,    // quanto acende o núcleo creme

    // Repouso
    breathe: .012,     // amplitude da respiração
    breathePeriod: 6.9,// período da respiração (s)
    drift: 1,          // amplitude da deriva das cores
    idleSpeed: 1,      // velocidade da deriva

    respectReducedMotion: true,
    clickToSpeak: true,
  };

  // Manchas: posição/tamanho no orb CSS, deriva e reação à voz (push em %, grow em escala)
  const BLOBS = {
    b1: { ax: 8,  ay: 10, fx: .09, fy: .07, ph: 0,   push: [-4, 6], grow: .22, box: [38, -18, 70, 70], color: "orange" },
    b2: { ax: 12, ay: 12, fx: .11, fy: .13, ph: 1.7, push: [ 8, 2], grow: .28, box: [68, 34, 45, 50],  color: "yellow" },
    b4: { ax: 10, ay: 8,  fx: .08, fy: .10, ph: 4.4, push: [-4, 8], grow: .18, box: [10, 64, 70, 45],  color: "warm" },
    b5: { ax: 14, ay: 6,  fx: .12, fy: .09, ph: 2.2, push: [ 6, 8], grow: .22, box: [52, 74, 38, 38],  color: "peach" },
    b3: { ax: 12, ay: 10, fx: .10, fy: .08, ph: 3.1, push: [ 4,-2], grow: .18, box: [2, 22, 58, 54],   color: "cream" },
  };
  const ORDER = ["b1", "b2", "b4", "b5", "b3"]; // de baixo para cima (creme por cima)

  const MARKUP = '<span class="core"><span class="blob b1"></span><span class="blob b2"></span>' +
    '<span class="blob b4"></span><span class="blob b5"></span><span class="blob b3"></span></span><span class="rim"></span>';

  // ---------- Shader líquido ----------
  const PAD = .12; // margem do canvas à volta do orb (fração do tamanho)
  const VERT = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";
  const FRAG = `
precision highp float;
uniform vec2 res;
uniform float t, lvl, flow, wscale, wob, talk, soft, creamA, clouds, shadowA;
uniform vec3 base, shadowC;
uniform vec3 col[5];
uniform vec4 blob[5];   // xy = centro, zw = raios
const float PAD = ${PAD.toFixed(3)};

vec2 hash(vec2 p){ p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3))); return -1. + 2. * fract(sin(p) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p), u = f * f * (3. - 2. * f);
  return mix(mix(dot(hash(i), f), dot(hash(i + vec2(1, 0)), f - vec2(1, 0)), u.x),
             mix(dot(hash(i + vec2(0, 1)), f - vec2(0, 1)), dot(hash(i + vec2(1, 1)), f - vec2(1, 1)), u.x), u.y);
}
float fbm5(vec2 p){ float v = 0., a = .5; for (int i = 0; i < 5; i++){ v += a * noise(p); p = p * 2.1 + vec2(3.1, 7.7); a *= .5; } return v; }
float fbm(vec2 p){ float v = 0., a = .5; for (int i = 0; i < 4; i++){ v += a * noise(p); p = p * 2.03 + vec2(1.7, 9.2); a *= .5; } return v; }

void main(){
  vec2 p = (gl_FragCoord.xy / res - .5) * (1. + 2. * PAD);   // orb com raio .5
  float r = length(p);

  // Borda líquida: ruído à volta do círculo (sem costura) — ondula mais ao falar
  vec2 dir = r > 0. ? p / r : vec2(1, 0);
  float e = noise(dir * 1.2 + vec2(t * .35, -t * .27)) + .35 * noise(dir * 2.3 - vec2(t * .5, t * .2));
  float edge = .5 + e * .05 * (wob + lvl * talk);
  float aa = 1.5 / res.y * (1. + 2. * PAD);
  float alpha = smoothstep(edge + aa, edge - aa, r);

  // Distorção em dois níveis: as cores escorrem como um líquido
  vec2 q = vec2(fbm(p * wscale + vec2(0., t * .18)), fbm(p * wscale + vec2(5.2, 1.3) - t * .15));
  vec2 w = p + flow * (1. + lvl * .8) * q;
  vec2 q2 = vec2(fbm(w * wscale * 1.4 + vec2(1.7, 9.2) + t * .1), fbm(w * wscale * 1.4 + vec2(8.3, 2.8) - t * .12));
  w += flow * .6 * q2;

  // Base: gradiente vertical (profundo em cima, claro em baixo), como luz a vir de baixo
  vec3 c = mix(col[2], base, smoothstep(-.45, .35, w.y));
  for (int i = 0; i < 5; i++){
    vec2 d = (w - blob[i].xy) / blob[i].zw;
    float k = exp(-dot(d, d) * soft);
    if (i == 4) k *= creamA;
    c = mix(c, col[i], clamp(k, 0., 1.));
  }

  // Nuvens: wisps claros e bolsas mais fundas, arrastados pelo mesmo fluxo
  if (clouds > 0.){
    float d = fbm5(w * wscale * 1.15 + vec2(t * .06, -t * .04));
    d += .3 * fbm5(w * wscale * 2.6 - vec2(t * .09, t * .05));
    c = mix(c, col[4], clamp(d * clouds * 1.6, 0., .85));
    c = mix(c, col[0], clamp(-d * clouds * 1.2, 0., .6));
  }

  // Superfície: borda ligeiramente mais funda e uma linha de luz no topo
  float rn = r / edge;
  c = mix(c, c * vec3(.99, .95, .92), .35 * smoothstep(.75, 1., rn));
  c += .08 * smoothstep(.84, 1., rn) * max(0., dot(dir, vec2(-.35, .94)));

  // Sombra suave por baixo (fica fora do orb)
  float sd = length((p - vec2(0., -.045)) * vec2(1., 1.08));
  float sa = .26 * shadowA * smoothstep(.6, .42, sd) * (1. - alpha);

  gl_FragColor = vec4(c * alpha + shadowC * sa, alpha + sa);
}`;

  function hex(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; }

  function makeLiquid(el) {
    const canvas = document.createElement("canvas");
    canvas.className = "liquid-canvas";
    const gl = canvas.getContext("webgl", { premultipliedAlpha: true, antialias: false, alpha: true });
    if (!gl) return null;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const prog = gl.createProgram();
    try { gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG)); }
    catch (e) { console.warn("Orb: shader falhou, a usar CSS.", e); return null; }
    gl.linkProgram(prog); gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    const U = {};
    ["res", "t", "lvl", "flow", "wscale", "wob", "talk", "soft", "creamA", "clouds", "shadowA", "base", "shadowC", "col", "blob"].forEach(n => U[n] = gl.getUniformLocation(prog, n));
    el.appendChild(canvas);

    let w = 0, h = 0;
    function resize() {
      const dpr = Math.min(2, devicePixelRatio || 1);
      const px = Math.round(el.offsetWidth * (1 + 2 * PAD) * dpr);
      if (px !== w) { w = h = canvas.width = canvas.height = px; gl.viewport(0, 0, w, h); }
    }
    return {
      canvas,
      draw(u) {
        resize();
        gl.uniform2f(U.res, w, h);
        gl.uniform1f(U.t, u.t); gl.uniform1f(U.lvl, u.lvl);
        gl.uniform1f(U.flow, u.flow); gl.uniform1f(U.wscale, u.wscale); gl.uniform1f(U.wob, u.wob); gl.uniform1f(U.talk, u.talk);
        gl.uniform1f(U.soft, u.soft); gl.uniform1f(U.creamA, u.creamA);
        gl.uniform1f(U.clouds, u.clouds); gl.uniform1f(U.shadowA, u.shadowA);
        gl.uniform3fv(U.base, u.base); gl.uniform3fv(U.shadowC, u.shadowC);
        gl.uniform3fv(U.col, u.col); gl.uniform4fv(U.blob, u.blob);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  }

  let audioCtx = null;
  const elementSources = new WeakMap(); // um MediaElementSource por elemento

  function createOrb(el, opts = {}) {
    const s = Object.assign({}, DEFAULTS, opts);
    if (!el.querySelector(".core")) el.innerHTML = MARKUP;
    const blobs = [...el.querySelectorAll(".blob")].map(b => ({ el: b, c: BLOBS[b.classList[1]], cream: b.classList.contains("b3") }));
    const reduced = s.respectReducedMotion && matchMedia("(prefers-reduced-motion: reduce)").matches;
    let liquid = null, liquidTried = false;

    function applyStyle() {
      if (s.size) el.style.setProperty("--size", s.size + "px"); else el.style.removeProperty("--size");
      el.style.setProperty("--blur", s.blur);
      for (const k of ["orange", "peach", "yellow", "warm", "cream"]) el.style.setProperty("--" + k, s[k]);
      el.style.setProperty("--shadow", hex(s.shadowColor).map(v => Math.round(v * 255)).join(", "));
      el.style.setProperty("--shadowA", s.shadow);
      if (s.liquid && !liquidTried) { liquidTried = true; liquid = makeLiquid(el); }
      el.classList.toggle("liquid", !!(s.liquid && liquid));
    }
    applyStyle();

    let speaking = false, manual = null, analyser = null, src = null, buf = null;
    let level = 0, t = 0, last = performance.now(), running = false;
    let syl = { start: 0, dur: 0, amp: 0 }, phraseEnd = 0, pauseEnd = 0;
    const rand = (a, b) => a + Math.random() * Math.max(0, b - a);

    function speechLevel(now) {
      if (now < pauseEnd) return 0;
      if (now > phraseEnd) {
        pauseEnd = now + rand(s.pauseMin, s.pauseMax);
        phraseEnd = pauseEnd + rand(s.phraseMin, s.phraseMax);
        return 0;
      }
      if (now > syl.start + syl.dur) syl = { start: now, dur: rand(s.sylMin, s.sylMax), amp: rand(s.ampMin, 1) };
      const p = (now - syl.start) / syl.dur;
      return syl.amp * Math.sin(Math.PI * Math.min(1, p)) ** .7 * (.85 + .15 * Math.sin(now / 37));
    }

    function audioLevel() {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      return Math.min(1, Math.sqrt(sum / buf.length) * s.gain);
    }

    // Posição de uma mancha neste instante (em % do orb), partilhada pelos dois estilos
    function blobState(c) {
      const x = Math.sin(t * c.fx * 6.283 + c.ph) * c.ax * s.drift + c.push[0] * level * s.pushMul;
      const y = Math.cos(t * c.fy * 6.283 + c.ph * 1.3) * c.ay * s.drift + c.push[1] * level * s.pushMul;
      const sc = 1 + Math.sin(t * .5 + c.ph) * .06 * s.drift + c.grow * level * s.growMul;
      return { x, y, sc };
    }

    function frame(now) {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      const target = manual ?? (analyser ? audioLevel() : speaking ? speechLevel(now) : 0);
      level += (target - level) * (target > level ? s.attack : s.release);
      t += dt * s.idleSpeed * (1 + level * s.speedBoost);

      const breathe = Math.sin(now / 1000 * 2 * Math.PI / s.breathePeriod) * s.breathe;
      el.style.setProperty("--s", (1 + breathe + level * s.scaleAmt).toFixed(4));
      el.style.setProperty("--halo", Math.min(1, level * s.haloAmt).toFixed(3));
      el.style.setProperty("--haloS", (1 + level * .12 * s.haloAmt).toFixed(3));
      const creamA = 1 - s.creamGlow * (1 - level);

      if (el.classList.contains("liquid")) {
        const col = [], blob = [];
        for (const k of ORDER) {
          const c = BLOBS[k], { x, y, sc } = blobState(c), [l, tp, bw, bh] = c.box;
          // % da caixa (com transform a partir do centro) → coordenadas do shader (raio .5, y para cima)
          const cx = (l + bw / 2 + x * bw / 100) / 100 - .5;
          const cy = .5 - (tp + bh / 2 + y * bh / 100) / 100;
          blob.push(cx, cy, bw / 200 * sc, bh / 200 * sc);
          col.push(...hex(s[c.color]));
        }
        liquid.draw({
          t, lvl: level, flow: s.flow, wscale: s.waveScale, wob: s.wobble, talk: s.wobbleTalk, creamA, clouds: s.clouds, shadowA: s.shadow, shadowC: hex(s.shadowColor),
          soft: Math.max(.3, .095 / Math.max(.01, s.blur)), base: hex(s.peach), col, blob,
        });
      } else {
        for (const { el: b, c, cream } of blobs) {
          const { x, y, sc } = blobState(c);
          b.style.transform = `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${sc.toFixed(3)})`;
          if (cream) b.style.opacity = creamA.toFixed(3);
        }
      }

      if (reduced) { running = false; return; }
      requestAnimationFrame(frame);
    }
    function kick() { if (!running) { running = true; last = performance.now(); requestAnimationFrame(frame); } }
    kick();

    function speak(on = !speaking) {
      speaking = on; phraseEnd = 0; pauseEnd = 0;
      el.classList.toggle("active", speaking);
      el.setAttribute("aria-pressed", speaking);
      kick();
    }
    if (s.clickToSpeak) el.addEventListener("click", () => speak());

    return {
      settings: s,
      get level() { return level; },
      get speaking() { return speaking; },
      get isLiquid() { return el.classList.contains("liquid"); },
      speak,
      update(p) { Object.assign(s, p); applyStyle(); kick(); },
      setLevel(v) { manual = v == null ? null : Math.max(0, Math.min(1, v)); kick(); },
      connect(source) {
        audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
        audioCtx.resume();
        this.disconnect();
        const isStream = source instanceof MediaStream;
        if (isStream) src = audioCtx.createMediaStreamSource(source);
        else {
          if (!elementSources.has(source)) {
            const n = audioCtx.createMediaElementSource(source);
            n.connect(audioCtx.destination); // continua a ouvir-se
            elementSources.set(source, n);
          }
          src = elementSources.get(source);
        }
        analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024;
        buf = new Uint8Array(analyser.fftSize);
        src.connect(analyser);
        kick();
        return audioCtx;
      },
      disconnect() {
        if (src && analyser) { try { src.disconnect(analyser); } catch (e) {} }
        analyser = null; src = null;
      },
    };
  }

  window.createOrb = createOrb;
  window.ORB_DEFAULTS = DEFAULTS;
})();
