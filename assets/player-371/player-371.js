/*
 * Player 371 — BikeIn'House
 * Logo no meio: pausa/play. Ferramentas dos lados: voltar/passar.
 * Sem nome de música na tela. Começa no primeiro toque da página e
 * sobe do volume zero ao máximo em 3 segundos.
 */
(function () {
  'use strict';

  if (window.__bikeInHousePlayer371Loaded) return;
  window.__bikeInHousePlayer371Loaded = true;

  var FADE_MS = 3000;
  var STORAGE_KEY = 'bikeinhouse-player-371-v2';
  var scriptUrl = document.currentScript && document.currentScript.src
    ? document.currentScript.src
    : window.location.href;
  var baseUrl = scriptUrl.replace(/assets\/player-371\/player-371\.js(?:\?.*)?$/, '');

  function asset(path) {
    return new URL(path, baseUrl).href;
  }

  // Somente caminho e estilo interno. Nenhum nome é exibido na página.
  var tracks = [
    { src: asset('assets/musicas/01-metal-aco-e-corrente-1.mp3'), style: 'metal' },
    { src: asset('assets/musicas/02-metal-aco-e-corrente-2.mp3'), style: 'metal' },
    { src: asset('assets/musicas/03-rock-gaucho-bah-minha-bike-voltou.mp3'), style: 'rock-gaucho' },
    { src: asset('assets/musicas/04-campeira-no-galpao-da-bikeinhouse.mp3'), style: 'campeira' },
    { src: asset('assets/musicas/05-reggae-pedala-leve.mp3'), style: 'reggae' },
    { src: asset('assets/musicas/06-parodia-o-pneu-furou-de-novo.mp3'), style: 'parodia' },
    { src: asset('assets/musicas/07-carro-de-som-atencao-porto-alegre.mp3'), style: 'carro-de-som' },
    { src: asset('assets/musica-bikeinhouse.mp3'), style: 'oficina' }
  ];

  function shuffle(list) {
    var copy = list.slice();
    for (var i = copy.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function queueIsValid(queue, firstStyleToAvoid) {
    if (!Array.isArray(queue) || queue.length !== tracks.length) return false;
    var seen = {};
    for (var i = 0; i < queue.length; i++) {
      var index = queue[i];
      if (!Number.isInteger(index) || index < 0 || index >= tracks.length || seen[index]) return false;
      seen[index] = true;
      var previous = queue[(i - 1 + queue.length) % queue.length];
      if (tracks[index].style === tracks[previous].style) return false;
    }
    if (firstStyleToAvoid && tracks[queue[0]].style === firstStyleToAvoid) return false;
    return true;
  }

  function buildQueue(firstIndex, firstStyleToAvoid) {
    var all = tracks.map(function (_, index) { return index; });
    for (var attempt = 0; attempt < 1000; attempt++) {
      var queue;
      if (firstIndex === null || firstIndex === undefined) {
        queue = shuffle(all);
      } else {
        queue = [firstIndex].concat(shuffle(all.filter(function (index) {
          return index !== firstIndex;
        })));
      }
      if (queueIsValid(queue, firstStyleToAvoid)) return queue;
    }
    // Reserva determinística: estilos alternados, inclusive na volta ao início.
    return firstIndex === 0
      ? [0, 2, 3, 4, 5, 6, 7, 1]
      : [2, 3, 4, 5, 6, 7, 0, 1];
  }

  function readState() {
    try {
      var raw = window.sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var state = JSON.parse(raw);
      if (!queueIsValid(state.queue, null)) return null;
      if (!Number.isInteger(state.position) || state.position < 0 || state.position >= tracks.length) return null;
      if (state.intent !== 'playing' && state.intent !== 'paused') return null;
      if (!Number.isFinite(state.time) || state.time < 0) state.time = 0;
      return state;
    } catch (error) {
      return null;
    }
  }

  var saved = readState();
  var queue = saved ? saved.queue.slice() : buildQueue(0, null);
  var position = saved ? saved.position : 0;
  var intent = saved ? saved.intent : 'playing';
  var restoreTime = saved ? saved.time : 0;
  var gateOpen = false;
  var pendingFade = false;
  var fadeFrame = null;
  var consecutiveErrors = 0;
  var lastSavedAt = 0;
  var audioContext = null;
  var gainNode = null;
  var audioGraphReady = false;

  // Remove visualmente qualquer player/rótulo antigo e impede que um
  // áudio antigo, mesmo já capturado por script anterior, toque junto.
  document.querySelectorAll('#player-371, #faixa-atual-371, .faixa-atual').forEach(function (element) {
    element.remove();
  });
  document.querySelectorAll('audio').forEach(function (oldAudio) {
    try { oldAudio.pause(); } catch (error) {}
    oldAudio.remove();
  });
  if (window.HTMLMediaElement && !window.HTMLMediaElement.prototype.__player371Guard) {
    var originalPlay = window.HTMLMediaElement.prototype.play;
    window.HTMLMediaElement.prototype.play = function () {
      if (this.tagName === 'AUDIO' && this.dataset.player371 !== '1') {
        return Promise.resolve();
      }
      return originalPlay.apply(this, arguments);
    };
    window.HTMLMediaElement.prototype.__player371Guard = true;
  }

  var style = document.createElement('style');
  style.id = 'player-371-estilo';
  style.textContent = [
    '#player-371-final{position:fixed;left:max(8px,env(safe-area-inset-left));bottom:calc(50px + env(safe-area-inset-bottom,0px));z-index:8500;width:min(3.125cm,31.25vw);aspect-ratio:2/1;line-height:0;-webkit-tap-highlight-color:transparent;filter:drop-shadow(0 6px 16px rgba(0,0,0,.65))}',
    '#player-371-final img{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:contain;pointer-events:none;user-select:none;-webkit-user-select:none}',
    '#player-371-final button{position:absolute;top:0;height:100%;border:0;background:transparent;cursor:pointer;padding:0;margin:0;-webkit-tap-highlight-color:transparent}',
    '#player-371-final button:active{background:rgba(74,222,128,.14);border-radius:14px}',
    '#player-371-final button:focus-visible{outline:3px solid #4ade80;outline-offset:-3px;border-radius:14px}',
    '#player-371-final .player-371-anterior{left:0;width:27%}',
    '#player-371-final .player-371-meio{left:27%;width:46%}',
    '#player-371-final .player-371-proxima{right:0;width:27%}',
    '@media (max-width:380px){#player-371-final{width:min(3.125cm,31.25vw)}}'
  ].join('\n');
  document.head.appendChild(style);

  var audio = document.createElement('audio');
  audio.id = 'musica-fundo-371';
  audio.dataset.player371 = '1';
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  document.body.appendChild(audio);

  var player = document.createElement('div');
  player.id = 'player-371-final';
  player.setAttribute('role', 'group');
  player.setAttribute('aria-label', 'Controles de música');

  var imagePlaying = document.createElement('img');
  imagePlaying.src = asset('assets/player-371/player-371-tocando.webp');
  imagePlaying.alt = '';
  imagePlaying.setAttribute('aria-hidden', 'true');
  imagePlaying.draggable = false;

  var imagePaused = document.createElement('img');
  imagePaused.src = asset('assets/player-371/player-371-pausado.webp');
  imagePaused.alt = '';
  imagePaused.setAttribute('aria-hidden', 'true');
  imagePaused.draggable = false;

  var buttonPrevious = document.createElement('button');
  buttonPrevious.type = 'button';
  buttonPrevious.className = 'player-371-anterior';
  buttonPrevious.setAttribute('aria-label', 'Voltar música');

  var buttonMiddle = document.createElement('button');
  buttonMiddle.type = 'button';
  buttonMiddle.className = 'player-371-meio';
  buttonMiddle.setAttribute('aria-label', 'Tocar música');
  buttonMiddle.setAttribute('aria-pressed', 'false');

  var buttonNext = document.createElement('button');
  buttonNext.type = 'button';
  buttonNext.className = 'player-371-proxima';
  buttonNext.setAttribute('aria-label', 'Passar música');

  player.appendChild(imagePlaying);
  player.appendChild(imagePaused);
  player.appendChild(buttonPrevious);
  player.appendChild(buttonMiddle);
  player.appendChild(buttonNext);
  document.body.appendChild(player);

  function positionSocialButtons() {
    var rect = player.getBoundingClientRect();
    var height = rect && rect.height ? rect.height : 59.06;
    var bottom = 'calc(' + Math.ceil(height + 60) + 'px + env(safe-area-inset-bottom))';
    document.querySelectorAll('.redes-flutuantes').forEach(function (social) {
      social.style.bottom = bottom;
      social.style.left = '6px'; social.style.gap = '8px'; social.querySelectorAll('a').forEach(function (link) { link.style.width = '44px'; link.style.height = '44px'; link.style.flex = '0 0 44px'; }); social.style.zIndex = '9000';
    });
  }

  function saveState(force) {
    var now = Date.now();
    if (!force && now - lastSavedAt < 5000) return;
    lastSavedAt = now;
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        queue: queue,
        position: position,
        intent: intent,
        time: Number.isFinite(audio.currentTime) ? audio.currentTime : 0
      }));
    } catch (error) {}
  }

  function updateUI() {
    var playing = !audio.paused && !audio.ended;
    imagePlaying.style.display = playing ? 'block' : 'none';
    imagePaused.style.display = playing ? 'none' : 'block';
    buttonMiddle.setAttribute('aria-label', playing ? 'Pausar música' : 'Tocar música');
    buttonMiddle.setAttribute('aria-pressed', playing ? 'true' : 'false');
  }

  function cancelFade() {
    if (fadeFrame !== null && window.cancelAnimationFrame) {
      window.cancelAnimationFrame(fadeFrame);
    }
    fadeFrame = null;
  }

  function setOutputVolume(value) {
    var volume = Math.min(1, Math.max(0, value));
    audio.volume = volume;
    if (gainNode) gainNode.gain.value = volume;
  }

  function ensureAudioGraph() {
    // No iPhone, audio.volume não é ajustável. O ganho do Web Audio
    // garante a subida suave também lá; nos demais, é só reforço.
    try {
      var AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      if (!audioContext) audioContext = new AudioContextClass();
      if (!audioGraphReady) {
        var source = audioContext.createMediaElementSource(audio);
        gainNode = audioContext.createGain();
        source.connect(gainNode);
        gainNode.connect(audioContext.destination);
        audioGraphReady = true;
      }
      if (audioContext.state === 'suspended') {
        var resumed = audioContext.resume();
        if (resumed && resumed.catch) resumed.catch(function () {});
      }
    } catch (error) {
      gainNode = null;
    }
  }

  function startFade() {
    cancelFade();
    pendingFade = false;
    var startedAt = null;
    function step(timestamp) {
      if (startedAt === null) startedAt = timestamp;
      var elapsed = timestamp - startedAt;
      var progress = Math.min(1, Math.max(0, elapsed / FADE_MS));
      setOutputVolume(progress);
      if (progress < 1 && !audio.paused) {
        fadeFrame = window.requestAnimationFrame(step);
      } else {
        setOutputVolume(1);
        fadeFrame = null;
      }
    }
    fadeFrame = window.requestAnimationFrame(step);
  }

  function loadTrack(timeToRestore) {
    restoreTime = Number.isFinite(timeToRestore) ? timeToRestore : 0;
    audio.src = tracks[queue[position]].src;
    audio.load();
    updateUI();
    saveState(true);
  }

  function playMusic(withFade) {
    intent = 'playing';
    ensureAudioGraph();
    if (withFade) {
      pendingFade = true;
      setOutputVolume(0);
    } else {
      pendingFade = false;
      cancelFade();
      setOutputVolume(1);
    }
    var result;
    try {
      result = audio.play();
    } catch (error) {
      updateUI();
      saveState(true);
      return Promise.resolve(false);
    }
    if (result && typeof result.then === 'function') {
      return result.then(function () {
        gateOpen = true;
        removeGateListeners();
        updateUI();
        saveState(true);
        return true;
      }).catch(function () {
        gateOpen = false;
        pendingFade = false;
        updateUI();
        saveState(true);
        return false;
      });
    }
    gateOpen = true;
    removeGateListeners();
    updateUI();
    saveState(true);
    return Promise.resolve(true);
  }

  function pauseMusic() {
    intent = 'paused';
    pendingFade = false;
    cancelFade();
    audio.pause();
    updateUI();
    saveState(true);
  }

  function changeTrack(direction) {
    var wasGateOpen = gateOpen;
    if (direction > 0 && position === queue.length - 1) {
      var lastStyle = tracks[queue[position]].style;
      queue = buildQueue(null, lastStyle);
      position = 0;
    } else {
      position = (position + direction + queue.length) % queue.length;
    }
    loadTrack(0);
    return playMusic(!wasGateOpen);
  }

  function isPlayerTarget(event) {
    return !!(event.target && event.target.closest && event.target.closest('#player-371-final'));
  }

  function firstTouch(event) {
    if (gateOpen || isPlayerTarget(event)) return;
    if (intent !== 'playing') {
      removeGateListeners();
      return;
    }
    playMusic(true);
  }

  function removeGateListeners() {
    document.removeEventListener('pointerdown', firstTouch, true);
    document.removeEventListener('touchstart', firstTouch, true);
    document.removeEventListener('click', firstTouch, true);
    document.removeEventListener('keydown', firstTouch, true);
  }

  document.addEventListener('pointerdown', firstTouch, true);
  document.addEventListener('touchstart', firstTouch, true);
  document.addEventListener('click', firstTouch, true);
  document.addEventListener('keydown', firstTouch, true);

  buttonMiddle.addEventListener('click', function (event) {
    event.stopPropagation();
    if (!audio.paused && !audio.ended) {
      pauseMusic();
    } else {
      playMusic(!gateOpen);
    }
  });
  buttonPrevious.addEventListener('click', function (event) {
    event.stopPropagation();
    changeTrack(-1);
  });
  buttonNext.addEventListener('click', function (event) {
    event.stopPropagation();
    changeTrack(1);
  });

  audio.addEventListener('loadedmetadata', function () {
    if (restoreTime > 0 && Number.isFinite(audio.duration) && restoreTime < audio.duration - 1) {
      try { audio.currentTime = restoreTime; } catch (error) {}
    }
    restoreTime = 0;
  });
  audio.addEventListener('playing', function () {
    consecutiveErrors = 0;
    if (pendingFade) startFade();
    updateUI();
    saveState(true);
  });
  audio.addEventListener('play', updateUI);
  audio.addEventListener('pause', function () {
    updateUI();
    saveState(true);
  });
  audio.addEventListener('ended', function () {
    changeTrack(1);
  });
  audio.addEventListener('error', function () {
    if (!gateOpen && !pendingFade) return;
    consecutiveErrors++;
    if (consecutiveErrors < tracks.length) {
      changeTrack(1);
    } else {
      intent = 'paused';
      updateUI();
      saveState(true);
    }
  }, true);
  audio.addEventListener('timeupdate', function () { saveState(false); });

  window.addEventListener('resize', positionSocialButtons);
  window.addEventListener('pagehide', function () { saveState(true); });
  window.addEventListener('beforeunload', function () { saveState(true); });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) saveState(true);
  });
  imagePlaying.addEventListener('load', positionSocialButtons);
  imagePaused.addEventListener('load', positionSocialButtons);

  loadTrack(restoreTime);
  audio.volume = 0;
  updateUI();
  positionSocialButtons();
  window.requestAnimationFrame(positionSocialButtons);

  if (window.__PLAYER371_TEST__) {
    window.__player371 = {
      tracks: tracks,
      buildQueue: buildQueue,
      queueIsValid: queueIsValid,
      getState: function () {
        return {
          queue: queue.slice(),
          position: position,
          intent: intent,
          gateOpen: gateOpen,
          src: audio.src,
          volume: audio.volume,
          gain: gainNode ? gainNode.gain.value : null,
          paused: audio.paused
        };
      },
      firstTouch: firstTouch,
      changeTrack: changeTrack,
      pauseMusic: pauseMusic,
      playMusic: playMusic,
      audio: audio,
      player: player,
      buttons: {
        previous: buttonPrevious,
        middle: buttonMiddle,
        next: buttonNext
      }
    };
  }
})();
