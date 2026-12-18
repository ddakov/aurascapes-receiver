/*
 * AuraScapes Cast Web Receiver (Beta). Static files only: no backend, no accounts.
 *
 * Shows the scene's artwork full screen (image with crossfade and optional Ken Burns, or a
 * still 4K video) and plays its music and ambience as two independent looping channels.
 * All media is streamed from the phone's in-app server on the local Wi-Fi network; nothing
 * is uploaded anywhere. Messages use the custom namespace below (see CastProtocol.swift).
 *
 * Ambient animations (ambient.js, optional) run only for scenes whose message carries an
 * `animation` and while the phone's mix says `ambientAnimations: true`.
 */
'use strict';

const NAMESPACE = 'urn:x-cast:com.serdicastudio.aurascapes';
const RECEIVER_VERSION = '1.1';
const CROSSFADE_SECONDS = 2;

const state = {
  scene: null,
  playing: true,
  muted: false,
  kenBurns: true,
  ambient: false,       // ambient animations, only when the phone turns them on
  volumes: { music: 0.8, ambience: 0.6 },
  master: 1,            // sleep-timer fade
  errors: [],
  imageInfo: null,
};

const context = cast.framework.CastReceiverContext.getInstance();

// MARK: - Audio channels

const channels = {
  music: { kind: 'music', url: null, element: null, title: null },
  ambience: { kind: 'ambience', url: null, element: null, title: null },
};

function targetVolume(channel) {
  return state.muted ? 0 : clamp(state.volumes[channel.kind] * state.master);
}

function clamp(value) {
  return Math.min(1, Math.max(0, Number(value) || 0));
}

/** Linearly ramps an element's volume; a newer ramp on the same element replaces it. */
function ramp(element, to, seconds) {
  const token = (element._rampToken || 0) + 1;
  element._rampToken = token;
  const from = element.volume;
  const start = performance.now();
  return new Promise((resolve) => {
    if (seconds <= 0) { element.volume = clamp(to); resolve(); return; }
    const step = () => {
      if (element._rampToken !== token) { resolve(); return; }
      const t = Math.min(1, (performance.now() - start) / (seconds * 1000));
      element.volume = clamp(from + (to - from) * t);
      if (t < 1) { setTimeout(step, 50); } else { resolve(); }
    };
    step();
  });
}

function setTrack(channel, track) {
  const url = track ? track.url : null;
  channel.title = track ? track.title : null;
  if (channel.url === url) return;
  const old = channel.element;
  channel.url = url;
  channel.element = null;
  if (old) {
    ramp(old, 0, CROSSFADE_SECONDS).then(() => {
      old.pause();
      old.removeAttribute('src');
      old.load();
    });
  }
  if (!url) return;
  const element = new Audio();
  element.loop = true;
  element.preload = 'auto';
  element.volume = 0;
  element.addEventListener('error', () => {
    const code = element.error ? element.error.code : '?';
    logError(`${channel.kind} audio failed (code ${code}): ${url}`);
  });
  element.addEventListener('playing', () => sendStatus('audio-playing'));
  element.src = url;
  channel.element = element;
  if (state.playing) {
    element.play().catch((error) => logError(`${channel.kind} play() rejected: ${error.message}`));
  }
  ramp(element, targetVolume(channel), CROSSFADE_SECONDS);
}

/** Starts or pauses both channels and the Ken Burns drift to match `state.playing`. */
function applyTransport() {
  Object.values(channels).forEach((channel) => {
    const element = channel.element;
    if (!element) return;
    if (state.playing && element.paused) {
      element.play().catch((error) => logError(`${channel.kind} play() rejected: ${error.message}`));
    } else if (!state.playing && !element.paused) {
      element.pause();
    }
  });
  layers.forEach((layer) => {
    if (layer.querySelector('img')) layer.classList.toggle('kenburns', state.kenBurns);
  });
  document.querySelectorAll('.layer.kenburns img').forEach((img) => {
    img.style.animationPlayState = state.playing ? 'running' : 'paused';
  });
  if (ambient) {
    ambient.setRunning(state.playing);
    document.querySelectorAll('.layer.kenburns .ambient').forEach((element) => {
      element.style.animationPlayState = state.playing ? 'running' : 'paused';
    });
  }
}

/** Applies transport, then ramps both channels to their target volume over `seconds`. */
function applyMix(seconds) {
  applyTransport();
  Object.values(channels).forEach((channel) => {
    if (channel.element) ramp(channel.element, targetVolume(channel), seconds);
  });
}

// MARK: - Artwork

const layers = [document.getElementById('layer-a'), document.getElementById('layer-b')];
let frontLayer = 1;

/** Ambient Animation Engine (ambient.js), if loaded. */
const ambient = (typeof AuraAmbient !== 'undefined' && AuraAmbient && AuraAmbient.createEngine)
  ? AuraAmbient.createEngine(document, window)
  : null;

function gradient(palette) {
  const colors = (palette && palette.length) ? palette : ['#000000'];
  return `linear-gradient(45deg, ${(colors.length > 1 ? colors : colors.concat(colors)).join(', ')})`;
}

function showArtwork(scene) {
  const back = layers[1 - frontLayer];
  const front = layers[frontLayer];
  if (ambient) ambient.detach(back);
  back.innerHTML = '';
  back.classList.remove('kenburns');
  back.style.background = gradient(scene.palette);

  const reveal = () => {
    if (state.scene !== scene) return;
    back.classList.add('visible');
    front.classList.remove('visible');
    frontLayer = 1 - frontLayer;
    if (ambient) {
      // Stop the old scene's animation once it has faded out.
      const old = ambient.overlayFor(front);
      if (old) setTimeout(() => ambient.detach(front, old), CROSSFADE_SECONDS * 1000 + 200);
    }
    document.getElementById('splash').classList.add('hidden');
    showCaption(scene);
    sendStatus('artwork-shown');
  };

  if (scene.video) {
    const video = document.createElement('video');
    video.muted = true;
    video.loop = true;
    video.autoplay = true;
    video.playsInline = true;
    video.addEventListener('loadeddata', () => {
      state.imageInfo = { kind: 'video', width: video.videoWidth, height: video.videoHeight };
      reveal();
    }, { once: true });
    video.addEventListener('error', () => {
      logError(`video failed (code ${video.error ? video.error.code : '?'}): ${scene.video}`);
      reveal();
    }, { once: true });
    video.src = scene.video;
    back.appendChild(video);
  } else if (scene.image) {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      state.imageInfo = { kind: 'image', width: img.naturalWidth, height: img.naturalHeight };
      back.style.setProperty('--kb-scale', (1.06 + Math.random() * 0.06).toFixed(3));
      back.style.setProperty('--kb-x', `${(Math.random() * 4 - 2).toFixed(2)}%`);
      back.style.setProperty('--kb-y', `${(Math.random() * 3 - 1.5).toFixed(2)}%`);
      // Before Ken Burns starts, so the animation drifts in step with the image.
      if (ambient && scene.animation) ambient.attach(back, scene.animation);
      if (state.kenBurns) back.classList.add('kenburns');
      img.style.animationPlayState = state.playing ? 'running' : 'paused';
      reveal();
    };
    img.onerror = () => {
      logError(`image failed: ${scene.image}`);
      reveal();  // the palette gradient stays visible
    };
    img.src = scene.image;
    back.appendChild(img);
  } else {
    state.imageInfo = { kind: 'palette' };
    reveal();
  }
}

let captionTimer = null;
function showCaption(scene) {
  const caption = document.getElementById('caption');
  caption.querySelector('.title').textContent = scene.title || '';
  caption.querySelector('.subtitle').textContent = (scene.music && scene.music.title) || scene.artist || '';
  caption.classList.add('visible');
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => caption.classList.remove('visible'), 5000);
}

// MARK: - Messages

function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'scene':
      state.scene = message;
      showArtwork(message);
      setTrack(channels.music, message.music);
      setTrack(channels.ambience, message.ambience);
      break;
    case 'mix': {
      state.volumes.music = clamp(message.music);
      state.volumes.ambience = clamp(message.ambience);
      state.muted = !!message.muted;
      state.playing = !!message.playing;
      state.kenBurns = message.kenBurns !== false;
      state.ambient = message.ambientAnimations === true;
      if (ambient) ambient.setEnabled(state.ambient);
      const fade = Number(message.fadeOutSeconds) || 0;
      if (fade > 0) {
        // Sleep timer: start the fade once; repeated mix messages must not restart it.
        if (state.master !== 0) { state.master = 0; applyMix(fade); }
        else { applyTransport(); }
      } else {
        state.master = 1;
        applyMix(0.3);
      }
      break;
    }
    case 'getStatus':
      break;
    default:
      logError(`unknown message type: ${message.type}`);
  }
  sendStatus(message.type);
}

function logError(text) {
  state.errors.push(`${new Date().toISOString().substr(11, 8)} ${text}`);
  if (state.errors.length > 10) state.errors.shift();
  sendStatus('error');
}

function channelStatus(channel) {
  const element = channel.element;
  return {
    url: channel.url,
    title: channel.title,
    readyState: element ? element.readyState : null,
    paused: element ? element.paused : null,
    volume: element ? Number(element.volume.toFixed(2)) : null,
    currentTime: element ? Math.round(element.currentTime) : null,
    error: element && element.error ? element.error.code : null,
  };
}

function capability(codecs, width, height) {
  try {
    return context.canDisplayType('video/mp4', codecs, width, height, 30);
  } catch (error) {
    return null;
  }
}

function sendStatus(reason) {
  const status = {
    type: 'status',
    reason,
    receiverVersion: RECEIVER_VERSION,
    scene: state.scene ? state.scene.id : null,
    playing: state.playing,
    muted: state.muted,
    volumes: state.volumes,
    master: state.master,
    screen: `${window.screen.width}x${window.screen.height}@${window.devicePixelRatio}`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    artwork: state.imageInfo,
    music: channelStatus(channels.music),
    ambience: channelStatus(channels.ambience),
    h264UHD: capability('avc1.640033', 3840, 2160),
    hevcUHD: capability('hev1.1.6.L153.B0', 3840, 2160),
    ambient: ambient ? ambient.status() : null,
    errors: state.errors,
    userAgent: navigator.userAgent,
  };
  try {
    const capabilities = context.getDeviceCapabilities && context.getDeviceCapabilities();
    if (capabilities) status.deviceCapabilities = capabilities;
  } catch (error) { /* not ready yet */ }
  try {
    context.sendCustomMessage(NAMESPACE, undefined, status);
  } catch (error) {
    // No sender connected yet.
  }
}

// MARK: - Start

context.addCustomMessageListener(NAMESPACE, (event) => {
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (error) { logError('invalid JSON from sender'); return; }
  }
  handleMessage(data);
});

context.addEventListener(cast.framework.system.EventType.SENDER_CONNECTED, () => sendStatus('sender-connected'));

const options = new cast.framework.CastReceiverOptions();
options.customNamespaces = { [NAMESPACE]: cast.framework.system.MessageType.JSON };
options.disableIdleTimeout = true;   // a non-media app: keep showing artwork
options.skipPlayersLoad = true;      // audio/video elements only, no media player libraries
options.statusText = 'AuraScapes';
context.start(options);

// For diagnostics in the Chrome remote debugger and for the receiver's unit tests.
globalThis.auraReceiver = { state, channels, handleMessage, sendStatus, ambient };
