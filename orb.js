/*
  Orb do assistente — motor partilhado.

  const orb = createOrb(document.getElementById("orb"), { ...settings });
    orb.speak(true|false)   liga/desliga a fala simulada (também com clique / Enter / Espaço)
    orb.setLevel(0..1|null) nível manual; null volta ao modo normal
    orb.connect(el|stream)  segue a amplitude de um <audio>/<video> ou MediaStream (microfone)
    orb.disconnect()
    orb.update({ ... })     muda settings em tempo real
    orb.level               nível atual (0–1)
    orb.fusion              quanto as manchas estão fundidas (0–1)

  Ao falar, as manchas de cor convergem para o centro e orbitam umas às outras a
  velocidades diferentes: fundem-se e formam padrões sempre novos. Nas pausas separam-se.
*/
(function () {
  const DEFAULTS = {
    // Aspeto
    size: null,            // px; null = tamanho do CSS
    blur: .09,             // desfoque das manchas, fração do tamanho
    orange: "#ec6a3c", peach: "#f3955a", yellow: "#f7d46a", warm: "#f8cf74", cream: "#fdf7ea",
    shadow: 1,             // intensidade da sombra (0 em fundos escuros)
    shadowColor: "#d6783c",

    // Fusão ao falar
    converge: .85,         // quanto as manchas se juntam ao centro (0 = não se mexem)
    orbit: .2,             // raio da órbita à volta do centro (fração do orb)
    spin: 1,               // velocidade a que rodam umas à volta das outras
    fuseIn: .05,           // rapidez a juntar-se quando começa a falar
    fuseOut: .02,          // rapidez a separar-se nas pausas
    pulse: .5,             // quanto as sílabas abrem e fecham a órbita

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

  // Cada mancha: caixa no orb [left, top, w, h] em %, deriva em repouso, reação à voz,
  // e a sua órbita quando fundida (ângulo inicial, raio relativo, velocidade e sentido).
  const BLOBS = {
    b1: { box: [38, -18, 70, 70], ax: 8,  ay: 10, fx: .09, fy: .07, ph: 0,   push: [-4, 6], grow: .22, a0: 0,    rr: 1,   w: .9,   fs: .62 },
    b2: { box: [68, 34, 45, 50],  ax: 12, ay: 12, fx: .11, fy: .13, ph: 1.7, push: [ 8, 2], grow: .28, a0: 1.3,  rr: 1.2, w: -1.3, fs: .8 },
    b3: { box: [2, 22, 58, 54],   ax: 12, ay: 10, fx: .10, fy: .08, ph: 3.1, push: [ 4,-2], grow: .18, a0: 3.1,  rr: .8,  w: .6,   fs: .7 },
    b4: { box: [10, 64, 70, 45],  ax: 10, ay: 8,  fx: .08, fy: .10, ph: 4.4, push: [-4, 8], grow: .18, a0: 4.2,  rr: 1.1, w: -.75, fs: .62 },
    b5: { box: [52, 74, 38, 38],  ax: 14, ay: 6,  fx: .12, fy: .09, ph: 2.2, push: [ 6, 8], grow: .22, a0: 5.4,  rr: 1.4, w: 1.6,  fs: .95 },
  };

  const MARKUP = '<span class="core"><span class="blob b1"></span><span class="blob b2"></span>' +
    '<span class="blob b4"></span><span class="blob b5"></span><span class="blob b3"></span></span><span class="rim"></span>';

  const hexRgb = h => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
  const lerp = (a, b, k) => a + (b - a) * k;
  const ease = k => k * k * (3 - 2 * k);

  let audioCtx = null;
  const elementSources = new WeakMap(); // um MediaElementSource por elemento

  function createOrb(el, opts = {}) {
    const s = Object.assign({}, DEFAULTS, opts);
    if (!el.querySelector(".core")) el.innerHTML = MARKUP;
    const blobs = [...el.querySelectorAll(".blob")].map(b => ({ el: b, c: BLOBS[b.classList[1]], cream: b.classList.contains("b3") }));
    const reduced = s.respectReducedMotion && matchMedia("(prefers-reduced-motion: reduce)").matches;

    function applyStyle() {
      if (s.size) el.style.setProperty("--size", s.size + "px"); else el.style.removeProperty("--size");
      el.style.setProperty("--blur", s.blur);
      for (const k of ["orange", "peach", "yellow", "warm", "cream"]) el.style.setProperty("--" + k, s[k]);
      el.style.setProperty("--shadow", hexRgb(s.shadowColor).join(", "));
      el.style.setProperty("--shadowA", s.shadow);
    }
    applyStyle();

    let speaking = false, manual = null, analyser = null, src = null, buf = null;
    let level = 0, fusion = 0, t = 0, spinA = 0, last = performance.now(), running = false;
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

    function frame(now) {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      const target = manual ?? (analyser ? audioLevel() : speaking ? speechLevel(now) : 0);
      level += (target - level) * (target > level ? s.attack : s.release);

      // Fusão: segue a voz de forma mais lenta, para as manchas ficarem juntas durante
      // uma frase inteira e só se separarem nas pausas.
      const fTarget = Math.min(1, level * 2.2);
      fusion += (fTarget - fusion) * (fTarget > fusion ? s.fuseIn : s.fuseOut);
      const f = ease(Math.min(1, fusion)) * s.converge;

      t += dt * s.idleSpeed * (1 + level * s.speedBoost);
      spinA += dt * s.spin * (.35 + 1.4 * fusion + level);   // rodam mais quando estão juntas

      const breathe = Math.sin(now / 1000 * 2 * Math.PI / s.breathePeriod) * s.breathe;
      el.style.setProperty("--s", (1 + breathe + level * s.scaleAmt).toFixed(4));
      el.style.setProperty("--halo", Math.min(1, level * s.haloAmt).toFixed(3));
      el.style.setProperty("--haloS", (1 + level * .12 * s.haloAmt).toFixed(3));

      const orbitR = s.orbit * 100 * (1 + (level - .4) * s.pulse);  // % do orb
      for (const { el: b, c, cream } of blobs) {
        const [l, tp, bw, bh] = c.box;
        // Repouso: deriva à volta da posição de origem (em % da própria mancha)
        const hx = Math.sin(t * c.fx * 6.283 + c.ph) * c.ax * s.drift + c.push[0] * level * s.pushMul;
        const hy = Math.cos(t * c.fy * 6.283 + c.ph * 1.3) * c.ay * s.drift + c.push[1] * level * s.pushMul;

        // Fundida: órbita à volta do centro do orb, cada uma com o seu raio, velocidade e sentido
        const ang = c.a0 + spinA * c.w;
        const r = orbitR * c.rr * (1 + .25 * Math.sin(spinA * 1.7 + c.ph));
        const cx = 50 + Math.cos(ang) * r, cy = 50 + Math.sin(ang) * r;   // % do orb
        const fx = (cx - (l + bw / 2)) / bw * 100, fy = (cy - (tp + bh / 2)) / bh * 100; // → % da mancha

        const x = lerp(hx, fx, f), y = lerp(hy, fy, f);
        const scIdle = 1 + Math.sin(t * .5 + c.ph) * .06 * s.drift;
        const sc = lerp(scIdle, c.fs, f) + c.grow * level * s.growMul;
        b.style.transform = `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${sc.toFixed(3)})`;
        if (cream) b.style.opacity = (1 - s.creamGlow * (1 - level)).toFixed(3);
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
      get fusion() { return fusion; },
      get speaking() { return speaking; },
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
