/*
  Orb do assistente — motor partilhado.

  const orb = createOrb(document.getElementById("orb"), { ...settings });
    orb.speak(true|false)   liga/desliga a fala simulada (também com clique / Enter / Espaço)
    orb.setLevel(0..1|null) nível manual; null volta ao modo normal
    orb.connect(el|stream)  segue a amplitude de um <audio>/<video> ou MediaStream (microfone)
    orb.disconnect()
    orb.update({ ... })     muda settings em tempo real
    orb.level               nível atual (0–1)
*/
(function () {
  const DEFAULTS = {
    // Aspeto
    size: null,            // px; null = tamanho do CSS
    blur: .09,             // desfoque das manchas, fração do tamanho
    glass: 1,              // intensidade do efeito de vidro (0–1)
    orange: "#ec6a3c", peach: "#f3955a", yellow: "#f7d46a", warm: "#f8cf74", cream: "#fdf7ea",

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

  // Deriva de cada mancha + reação à voz (push em %, grow em escala)
  const BLOBS = {
    b1: { ax: 8,  ay: 10, fx: .09, fy: .07, ph: 0,   push: [-4, 6], grow: .22 },
    b2: { ax: 12, ay: 12, fx: .11, fy: .13, ph: 1.7, push: [ 8, 2], grow: .28 },
    b3: { ax: 12, ay: 10, fx: .10, fy: .08, ph: 3.1, push: [ 4,-2], grow: .18 },
    b4: { ax: 10, ay: 8,  fx: .08, fy: .10, ph: 4.4, push: [-4, 8], grow: .18 },
    b5: { ax: 14, ay: 6,  fx: .12, fy: .09, ph: 2.2, push: [ 6, 8], grow: .22 },
  };

  const MARKUP = '<span class="core"><span class="blob b1"></span><span class="blob b2"></span>' +
    '<span class="blob b4"></span><span class="blob b5"></span><span class="blob b3"></span></span><span class="rim"></span>' +
    '<span class="glass"><i class="fresnel"></i><i class="arc"></i><i class="caustic"></i><i class="spec"></i><i class="dot"></i></span>';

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
      el.style.setProperty("--glass", s.glass);
      for (const k of ["orange", "peach", "yellow", "warm", "cream"]) el.style.setProperty("--" + k, s[k]);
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

    function frame(now) {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      const target = manual ?? (analyser ? audioLevel() : speaking ? speechLevel(now) : 0);
      level += (target - level) * (target > level ? s.attack : s.release);
      t += dt * s.idleSpeed * (1 + level * s.speedBoost);

      const breathe = Math.sin(now / 1000 * 2 * Math.PI / s.breathePeriod) * s.breathe;
      el.style.setProperty("--s", (1 + breathe + level * s.scaleAmt).toFixed(4));
      el.style.setProperty("--lvl", level.toFixed(3));
      el.style.setProperty("--halo", Math.min(1, level * s.haloAmt).toFixed(3));
      el.style.setProperty("--haloS", (1 + level * .12 * s.haloAmt).toFixed(3));

      for (const { el: b, c, cream } of blobs) {
        const x = Math.sin(t * c.fx * 6.283 + c.ph) * c.ax * s.drift + c.push[0] * level * s.pushMul;
        const y = Math.cos(t * c.fy * 6.283 + c.ph * 1.3) * c.ay * s.drift + c.push[1] * level * s.pushMul;
        const sc = 1 + Math.sin(t * .5 + c.ph) * .06 * s.drift + c.grow * level * s.growMul;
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
