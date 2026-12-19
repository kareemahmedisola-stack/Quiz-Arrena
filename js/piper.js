/* Piper offline voices for Quiz Arena.
   Runs the Piper neural voices fully inside the browser (WebAssembly), so speech needs no internet.
   Files used (all next to the game, in the piper folder): ort/ (ONNX runtime), runtime/ (phonemizer), voices/ + voices.json.
   Public API: Piper.init() Piper.status() Piper.error() Piper.voices() Piper.synth() Piper.say() Piper.preload()
   Piper.cancel() Piper.usable() Piper.engine.on(fn). Browser voices stay as the fallback if anything here fails. */
(function (root) {
  'use strict';
  var SCRIPT = (document.currentScript && document.currentScript.src) || (location.href);
  var BASE = new URL('../piper/', SCRIPT).href;           // .../piper/
  var CACHE = 'quiz-arena-piper-v1';                       // same name the service worker uses
  var listeners = [], state = 'idle', lastErr = '', voiceList = [], initP = null;
  var ortReady = null, phon = null, phonReady = null, phonOut = null;
  var sessions = {}, cfgs = {}, sessLoading = {}, queue = Promise.resolve(), gen = 0, memo = new Map();
  var curAudio = null;

  function emit(what) { listeners.forEach(function (f) { try { f(what) } catch (e) {} }) }
  function setState(s, err) { state = s; if (err) lastErr = err; emit('state') }
  function fail(msg) { var e = new Error(msg); e.piper = 1; return e }

  function loadScript(url) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script'); s.src = url; s.async = true;
      s.onload = res; s.onerror = function () { rej(fail('Could not load ' + url.split('/').pop())) };
      document.head.appendChild(s);
    });
  }
  function simdOK() {
    try { return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11])) } catch (e) { return false }
  }
  function wasmFiles() { return simdOK() ? ['ort/ort-wasm-simd.wasm'] : ['ort/ort-wasm.wasm'] }

  /* ---------- runtime: ONNX Runtime Web + the phonemizer ---------- */
  function loadOrt() {
    if (ortReady) return ortReady;
    ortReady = (root.ort ? Promise.resolve() : loadScript(BASE + 'ort/ort.wasm.min.js')).then(function () {
      if (!root.ort) throw fail('The ONNX runtime did not start');
      root.ort.env.wasm.wasmPaths = BASE + 'ort/';
      root.ort.env.wasm.numThreads = 1;      // single thread: works without special server headers
      root.ort.env.wasm.proxy = false;
    }).catch(function (e) { ortReady = null; throw e });
    return ortReady;
  }
  function loadPhonemizer() {
    if (phonReady) return phonReady;
    phonReady = (root.createPiperPhonemize ? Promise.resolve() : loadScript(BASE + 'runtime/piper_phonemize.js')).then(function () {
      return root.createPiperPhonemize({
        noExitRuntime: true,
        print: function (d) { if (phonOut) phonOut.push(d) },
        printErr: function () {},
        locateFile: function (u) { return BASE + 'runtime/' + u }
      });
    }).then(function (m) { phon = m; return m }).catch(function (e) { phonReady = null; throw e });
    return phonReady;
  }
  function phonemize(text, espeakVoice) {
    return loadPhonemizer().then(function (m) {
      phonOut = [];
      try { m.callMain(['-l', espeakVoice, '--input', JSON.stringify([{ text: text }]), '--espeak_data', '/espeak-ng-data']) }
      catch (e) { if (!phonOut.length) throw fail('The phonemizer failed') }
      var ids = [];
      phonOut.forEach(function (line) { try { ids = ids.concat(JSON.parse(line).phoneme_ids || []) } catch (e) {} });
      phonOut = null;
      if (!ids.length) throw fail('Nothing to say');
      return ids;
    });
  }

  /* ---------- voices ---------- */
  function fetchJSON(url) { return fetch(url).then(function (r) { if (!r.ok) throw fail('HTTP ' + r.status + ' for ' + url.split('/').pop()); return r.json() }) }
  function present(url) {   // is this file really there? (cache first so it also works offline)
    return (root.caches ? caches.match(url).catch(function () { return null }) : Promise.resolve(null)).then(function (hit) {
      if (hit) return true;
      return fetch(url, { method: 'HEAD' }).then(function (r) { return r.ok }, function () { return false });
    });
  }
  function init() {
    if (initP) return initP;
    setState('loading');
    initP = fetchJSON(BASE + 'voices.json').then(function (j) {
      return Promise.all((j.voices || []).map(function (v) {
        return present(BASE + 'voices/' + v.model).then(function (ok) { return ok ? v : null });
      }));
    }).then(function (arr) {
      voiceList = arr.filter(Boolean).map(function (v) {
        return { id: v.id, name: v.label + (v.gender ? ' (' + v.gender + ', ' + (v.lang || 'en') + ')' : ''), label: v.label, gender: v.gender || 'x', lang: v.lang || 'en', gain: v.gain || 1, model: v.model, config: v.config };
      });
      if (!voiceList.length) throw fail('No voice files were found in the piper/voices folder');
      setState('ready'); emit('voices');
    }).catch(function (e) { setState('failed', e.message || String(e)); initP = null; throw e });
    initP.catch(function () {});
    return initP;
  }
  function voiceAt(i) {
    if (typeof i === 'string') { for (var k = 0; k < voiceList.length; k++) if (voiceList[k].id === i) return voiceList[k]; }
    return voiceList[(typeof i === 'number' ? i : 0)] || voiceList[0];
  }
  function loadVoice(v) {
    if (sessions[v.id]) return Promise.resolve(sessions[v.id]);
    if (sessLoading[v.id]) return sessLoading[v.id];
    emit('loadingvoice');
    sessLoading[v.id] = Promise.all([loadOrt(), fetchJSON(BASE + 'voices/' + v.config), fetch(BASE + 'voices/' + v.model).then(function (r) {
      if (!r.ok) throw fail('HTTP ' + r.status + ' for ' + v.model); return r.arrayBuffer() })]).then(function (a) {
      cfgs[v.id] = a[1];
      return root.ort.InferenceSession.create(new Uint8Array(a[2]), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    }).then(function (s) { sessions[v.id] = s; delete sessLoading[v.id]; return s },
      function (e) { delete sessLoading[v.id]; throw e });
    return sessLoading[v.id];
  }

  /* ---------- synthesis ---------- */
  function wav(samples, rate, gain) {
    var n = samples.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    function w(o, s) { for (var i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)) }
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, n * 2, true);
    var fade = Math.min(Math.round(rate * 0.012), n >> 1);
    for (var i = 0; i < n; i++) {
      var x = samples[i] * gain; x = x > 0.92 ? 0.92 + (x - 0.92) * 0.15 : x < -0.92 ? -0.92 + (x + 0.92) * 0.15 : x;   // soft limiter
      if (i < fade) x *= i / fade; else if (i >= n - fade) x *= (n - 1 - i) / fade;                                       // no clicks
      x = Math.max(-1, Math.min(1, x)); dv.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }
  function run(text, v, o) {
    return loadVoice(v).then(function (s) {
      var cfg = cfgs[v.id];
      return phonemize(text, (cfg.espeak && cfg.espeak.voice) || 'en-gb').then(function (ids) {
        var inf = cfg.inference || {}, multi = (cfg.num_speakers || 1) > 1;
        var feeds = {
          input: new root.ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
          input_lengths: new root.ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
          scales: new root.ort.Tensor('float32', Float32Array.from([o.noise != null ? o.noise : (inf.noise_scale || 0.667), o.length != null ? o.length : (inf.length_scale || 1), o.noisew != null ? o.noisew : (inf.noise_w || 0.8)]), [3])
        };
        if (multi) feeds.sid = new root.ort.Tensor('int64', BigInt64Array.from([BigInt(o.sid || 0)]), [1]);
        return s.run(feeds);
      }).then(function (out) {
        var data = out[s.outputNames[0]].data;
        return wav(data, (cfg.audio && cfg.audio.sample_rate) || 22050, v.gain);
      });
    });
  }
  /* synth(text, voice, {length, noise, noisew}) -> Promise<object URL of a WAV>. Jobs run one at a time and
     jobs still waiting when cancel() is called are dropped, so old speech never blocks new speech. */
  function synth(text, voice, o) {
    o = o || {};
    var v = voiceAt(voice); if (!v) return Promise.reject(fail('No offline voice is ready'));
    var key = [v.id, o.length, o.noise, o.noisew, text].join('|');
    if (memo.has(key)) return memo.get(key);
    var g = gen;
    var p = queue.then(function () {
      if (g !== gen) { var c = new Error('cancelled'); c.cancelled = 1; throw c }
      return run(String(text), v, o);
    }).then(function (blob) {
      var url = URL.createObjectURL(blob);
      if (memo.size > 300) { var k0 = memo.keys().next().value; memo.get(k0).then(function (u) { URL.revokeObjectURL(u) }, function () {}); memo.delete(k0) }
      return url;
    });
    queue = p.catch(function () {});
    memo.set(key, p);
    p.catch(function () { memo.delete(key) });
    return p;
  }
  function cancel() { gen++ }

  function say(text, voice, o) {
    return init().then(function () { return synth(text, voice, o) }).then(function (u) {
      return new Promise(function (res) {
        if (curAudio) try { curAudio.pause() } catch (e) {}
        var a = new Audio(u); curAudio = a; a.onended = a.onerror = function () { res() };
        a.play().catch(function () { res() });
      });
    }).catch(function (e) { if (!e.cancelled) { lastErr = e.message || String(e); emit('error') } });
  }

  /* ---------- keep everything on the device ---------- */
  function preload(progress) {
    var files = ['voices.json', 'ort/ort.wasm.min.js'].concat(wasmFiles(), ['runtime/piper_phonemize.js', 'runtime/piper_phonemize.wasm', 'runtime/piper_phonemize.data']);
    return init().then(function () {
      voiceList.forEach(function (v) { files.push('voices/' + v.config, 'voices/' + v.model) });
      if (!root.caches) throw fail('This browser cannot store files for offline use (it needs https or localhost)');
      return caches.open(CACHE);
    }).then(function (c) {
      var i = 0;
      return files.reduce(function (p, f) {
        return p.then(function () {
          var url = BASE + f; i++; if (progress) progress(i, files.length, f.split('/').pop());
          return c.match(url).then(function (hit) {
            if (hit) return;
            return fetch(url).then(function (r) { if (!r.ok) throw fail('HTTP ' + r.status + ' for ' + f); return c.put(url, r) });
          });
        });
      }, Promise.resolve());
    });
  }

  root.Piper = {
    init: init, synth: synth, say: say, cancel: cancel, preload: preload,
    status: function () { return state }, error: function () { return lastErr },
    voices: function () { return voiceList.slice() },
    usable: function () { return state === 'ready' && voiceList.length > 0 },
    /* load a voice ahead of time so the first sentence is quick */
    warm: function (voice) { return init().then(function () { var v = voiceAt(voice); return v && loadVoice(v) }).then(function () { return phonemize('Ready.', 'en-gb-x-rp') }).then(function () { emit('voiceready') }) },
    gender: function (g, not) { for (var i = 0; i < voiceList.length; i++) if (voiceList[i].gender === g && voiceList[i].id !== not) return voiceList[i].id; return null },
    engine: { on: function (f) { listeners.push(f) } }
  };
})(window);
