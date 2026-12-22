/*
 * AuraScapes Cast Web Receiver (Beta). Static files only: no backend, no accounts.
 *
 * Shows the scene's artwork full screen (image with crossfade and optional Ken Burns, or a
 * still 4K video) and plays its music and ambience as two independent looping channels.
 * All media is streamed from the phone's in-app server on the local Wi-Fi network; nothing
 * is uploaded anywhere. Messages use the custom namespace below (see CastProtocol.swift).
 *
 * A `music` message (1.2) changes only the music track, for playlists; picture and ambience
 * carry on. Phones keep sending whole scenes to receivers that report an older version.
 *
 * Music never jumps from its last moment back to its start (1.3): shortly before a track ends it
 * crossfades into its own beginning, with the same fade the phone uses between tracks, while the
 * phone's mix says `musicRepeats: true` (Repeat Track or a collection of one). Otherwise the phone
 * sends the next track before the end, as in 1.2. Ambience loops are authored seamless.
 *
 * Pictures (1.4): a new one fades in over the old one, which stays fully visible until it is covered.
 * An animated loop lies over the still picture of its scene, which is kept. When the loop stops or
 * breaks off, the still picture is uncovered and the loop is loaded again; only when that keeps failing
 * does the phone hear "video failed". There is never a second loop beside another. A picture that is
 * already on is left alone when it is sent again, and the caption shows once per scene.
 *
 * Held media (1.5): the loop, the music track and the ambience are also loaded whole into this page's memory, so they
 * play on when the phone sleeps or leaves. Streaming stays the fallback: when the TV refuses such downloads, when
 * memory is short, or until a download is done. A `next` message names the next track and scene and the sleep timer;
 * they are loaded in advance, and only when the phone is gone at the time does the TV change by itself. Afterwards it
 * alternates between what it holds. The status says what is held and what was changed alone, so the phone can follow.
 *
 * Ambient animations (ambient.js, optional) run only for scenes whose message carries an
 * `animation` and while the phone's mix says `ambientAnimations: true`.
 */
'use strict';

const NAMESPACE = 'urn:x-cast:com.serdicastudio.aurascapes';
const RECEIVER_VERSION = '1.5';
const CROSSFADE_SECONDS = 2;

const state = {
  scene: null,
  playing: true,
  muted: false,
  kenBurns: true,
  ambient: false,       // ambient animations, only when the phone turns them on
  musicRepeats: false,  // the phone will not move on: crossfade the music into its own start
  volumes: { music: 0.8, ambience: 0.6 },
  master: 1,            // sleep-timer fade
  errors: [],
  imageInfo: null,
};

const context = cast.framework.CastReceiverContext.getInstance();

// MARK: - Held media

/** Downloads come in pieces, so an interrupted one goes on where it stopped and a more important one can go first. */
const PIECE_BYTES = 4e6;
const PIECE_MS = 20000;
/** All held media together; most TV boxes have 2 GB of memory for everything. */
const HOLD_BYTES = (navigator.deviceMemory || 2) <= 1 ? 90e6 : 200e6;
/** What the next scene's loop may need at least, before its download begins. */
const ROOM_FOR_NEXT = 30e6;
const TYPES = { mp4: 'video/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', jpg: 'image/jpeg', png: 'image/png' };

/** Whole files in memory, by file name: { source, bytes }. An address may change with the phone's; the names do not. */
const held = new Map();
/** Unfinished files: { parts, bytes, failures, notBefore }. */
const downloads = new Map();
/** Files that do not fit. */
const tooBig = new Set();
/** The media to hold, most important first: { name, url }. */
let wants = [];
let isDownloading = false;
let everDownloaded = false;
/** Why this TV cannot hold media, or null. */
let refused = null;

function nameOf(url) {
  if (!url) return null;
  const last = url.split('?')[0].split('/').pop();
  try { return decodeURIComponent(last); } catch (error) { return last; }
}

function isHeld(url) { return held.has(nameOf(url)); }
/** The held copy, or the phone's address. */
function sourceOf(url) { const copy = held.get(nameOf(url)); return copy ? copy.source : url; }
function heldBytes() { return [...held.values()].reduce((sum, file) => sum + file.bytes, 0); }
function canHold(url) {
  return !!url && !refused && !tooBig.has(nameOf(url)) && typeof fetch === 'function' && typeof Blob === 'function' && !!(window.URL || globalThis.URL).createObjectURL;
}

function loopURL() {
  if (followingLoop) return followingLoop.video;
  const picture = [incoming, topPicture(), recovery && recovery.picture].find((p) => p && p.kind === 'video');
  return picture ? picture.url : null;
}

function refreshHeld() {
  // The still picture too, so that the TV can come back to this scene alone.
  const list = [loopURL(), channels.music.url, channels.ambience.url, state.still && state.scene && state.still.id === state.scene.id ? state.still.url : null];
  const now = list.length;
  if (next) list.push(next.track && next.track.url, next.scene && next.scene.image, next.scene && next.scene.video, next.scene && next.scene.ambience && next.scene.ambience.url,
    next.scene && next.scene.music && next.scene.music.url);
  const seen = new Set();
  wants = list.map((url, index) => ({ url, name: nameOf(url), isNext: index >= now })).filter(({ url, name }) => url && !seen.has(name) && seen.add(name));
  // Whatever still plays keeps its copy.
  const inUse = new Set(seen);
  pictures.concat(leaving, incoming || []).forEach((p) => inUse.add(nameOf(p.url)));
  retiring.forEach((element) => inUse.add(element._name));
  [...held.keys()].filter((name) => !inUse.has(name)).forEach((name) => { URL.revokeObjectURL(held.get(name).source); held.delete(name); });
  [...downloads.keys()].filter((name) => !seen.has(name)).forEach((name) => downloads.delete(name));
  [...tooBig].filter((name) => !seen.has(name)).forEach((name) => tooBig.delete(name));
  download();
}

/** Loads one piece of the most important file that is not complete, then looks again. */
async function download() {
  if (isDownloading || !hasPhone()) return;
  const now = performance.now();
  const want = wants.find(({ url, name, isNext }) => canHold(url) && !held.has(name) && ((downloads.get(name) || {}).notBefore || 0) <= now
    && (!isNext || heldBytes() + ROOM_FOR_NEXT <= HOLD_BYTES));
  if (!want) return;
  isDownloading = true;
  const file = downloads.get(want.name) || { parts: [], bytes: 0, failures: 0, notBefore: 0 };
  downloads.set(want.name, file);
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  // A phone that sleeps does not hang up, it just goes silent.
  const timer = setTimeout(() => { if (abort) abort.abort(); }, PIECE_MS);
  try {
    const response = await fetch(want.url, { headers: { Range: `bytes=${file.bytes}-${file.bytes + PIECE_BYTES - 1}` }, cache: 'no-store', signal: abort ? abort.signal : undefined });
    if (response.status !== 206 && response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const piece = await response.arrayBuffer();
    const isWhole = response.status === 200;
    if (isWhole) { file.parts = []; file.bytes = 0; }
    file.parts.push(new Blob([piece]));
    file.bytes += piece.byteLength;
    file.failures = 0;
    everDownloaded = true;
    const total = Number(((response.headers.get('Content-Range') || '').split('/')[1])) || null;
    const isDone = isWhole || piece.byteLength < PIECE_BYTES || file.bytes === total;
    if (downloads.get(want.name) === file) {
      if (heldBytes() + Math.max(file.bytes, total || 0) > HOLD_BYTES) {
        tooBig.add(want.name);
        downloads.delete(want.name);
        holdEnded(want.name);
      } else if (isDone) {
        const blob = new Blob(file.parts, { type: TYPES[want.name.split('.').pop().toLowerCase()] || '' });
        held.set(want.name, { source: URL.createObjectURL(blob), bytes: file.bytes });
        downloads.delete(want.name);
        holdEnded(want.name);
        sendStatus('held');
      }
    }
  } catch (error) {
    file.failures += 1;
    file.notBefore = performance.now() + Math.min(30000, 1000 * 2 ** file.failures);
    // Blocked by the TV's browser rather than by the network: streaming works, this never will.
    if (!everDownloaded && file.failures >= 2 && hasPhone()) {
      refused = String((error && error.message) || error);
      sendStatus('held');
    }
    holdEnded(want.name);
  } finally {
    clearTimeout(timer);
    isDownloading = false;
  }
  setTimeout(download, 0);
}

/** A file is held, or cannot be for now: a loop that waited for it starts. */
function holdEnded(name) {
  if (incoming && incoming.kind === 'video' && incoming.isWaiting && nameOf(incoming.url) === name) startVideo(incoming);
}

function heldStatus() {
  const say = (...urls) => {
    const all = urls.filter(Boolean);
    if (!all.length) return null;
    if (all.every(isHeld)) return 'held';
    return all.some((url) => !isHeld(url) && !canHold(url)) ? 'streaming' : 'loading';
  };
  return {
    loop: say(loopURL()),
    music: say(channels.music.url),
    ambience: say(channels.ambience.url),
    nextMusic: next && next.track ? say(next.track.url) : null,
    nextScene: next && next.scene ? say(next.scene.image, next.scene.video) : null,
    megabytes: Math.round(heldBytes() / 1e6),
    refused,
  };
}

// MARK: - Without the phone

/** The phone asks for the status every 10 seconds, so a longer silence means that it sleeps. */
const SILENCE_MS = 25000;
/** A phone that is only slow gets the first word. */
const GRACE_MS = 3000;
let lastMessageAt = null;
/** From the phone's `next` message: { track, fade, scene, sceneAt, every, sleepAt, sleepFade }, times in this page's clock. */
let next = null;
/** What was changed here without the phone. */
let alone = {};
/** The scene shown alone whose loop follows once its still picture is on. */
let followingLoop = null;

function isAlone() { return lastMessageAt !== null && (!hasPhone() || performance.now() - lastMessageAt > SILENCE_MS); }

function planNext(message) {
  const now = performance.now();
  const at = (seconds) => (Number(seconds) >= 0 && seconds != null ? now + Number(seconds) * 1000 : null);
  next = {
    track: message.track || null,
    fade: fadeSecondsOf(message.fadeSeconds),
    scene: message.scene || null,
    sceneAt: at(message.sceneInSeconds),
    every: Number(message.sceneEverySeconds) || null,
    sleepAt: at(message.sleepInSeconds),
    sleepFade: Number(message.sleepFadeSeconds) || 10,
  };
}

/** The next track, if it is here. The one before becomes the next, so the TV alternates between the two. */
function nextTrackAlone(channel) {
  if (!next || !next.track || !isHeld(next.track.url) || nameOf(next.track.url) === nameOf(channel.url)) return false;
  const before = { url: channel.url, title: channel.title };
  setTrack(channel, next.track, next.fade);
  next.track = before;
  alone.music = true;
  sendStatus('alone');
  return true;
}

function nextSceneAlone() {
  const scene = next.scene;
  next.sceneAt = next.every ? performance.now() + next.every * 1000 : null;
  if (!scene || !scene.image || !isHeld(scene.image) || (state.scene && state.scene.id === scene.id)) return;
  const before = state.scene ? { ...state.scene, image: state.still && state.still.id === state.scene.id ? state.still.url : null, music: null } : null;
  followingLoop = scene.video && isHeld(scene.video) ? scene : null;
  alone.scene = true;
  state.scene = scene;
  state.still = { id: scene.id, url: scene.image };
  next.scene = before;
  showArtwork({ ...scene, video: null });
  if (scene.music && isHeld(scene.music.url)) {
    setTrack(channels.music, scene.music, fadeSecondsOf(scene.musicFadeSeconds));
    alone.music = true;
  }
  setTrack(channels.ambience, scene.ambience && (isHeld(scene.ambience.url) || nameOf(scene.ambience.url) === nameOf(channels.ambience.url)) ? scene.ambience : null);
  sendStatus('alone');
}

function sleepAlone() {
  const fade = next.sleepFade;
  next = null;
  alone.slept = true;
  state.master = 0;
  applyMix(fade);
  setTimeout(() => {
    if (!alone.slept) return;
    state.playing = false;
    applyTransport();
    endRecovery();
    const top = topPicture();
    if (top && top.kind === 'video' && stillUnder(top.scene.id)) uncover(top);
    sendStatus('alone');
  }, fade * 1000);
}

/** Once a second: sound that stands still, and what is due without the phone. */
function everySecond() {
  Object.values(channels).forEach(keepSounding);
  if (next && isAlone() && state.playing && state.master !== 0) {
    const now = performance.now();
    if (next.sleepAt && now >= next.sleepAt + GRACE_MS) sleepAlone();
    else if (next.sceneAt && now >= next.sceneAt + GRACE_MS) nextSceneAlone();
  }
  refreshHeld();
  setTimeout(everySecond, 1000);
}

/** Moves a streamed sound to its held copy: ambience as soon as that is there, music only when the stream stands still. */
function keepSounding(channel) {
  const element = channel.element;
  if (!element || element._held || element._ending || !state.playing || !isHeld(channel.url)) return;
  const now = performance.now();
  if (element._lastTime !== element.currentTime) { element._lastTime = element.currentTime; element._movedAt = now; }
  const hasStopped = !!element.error || now - element._movedAt >= 1500;
  if (!hasStopped && channel.kind === 'music') return;
  if (!hasStopped && element.readyState < 3) return;
  startElement(channel, channel.url, hasStopped ? 0.3 : CROSSFADE_SECONDS, element.currentTime);
}

// MARK: - Audio channels

const channels = {
  music: { kind: 'music', url: null, element: null, title: null, fade: CROSSFADE_SECONDS },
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

/** Replaced tracks that are still fading out. */
const retiring = new Set();

function endElement(element) {
  if (!retiring.delete(element)) return;
  element._rampToken = (element._rampToken || 0) + 1;  // stops its fade
  element.volume = 0;
  element.pause();
  element.removeAttribute('src');
  element.load();
}

function setTrack(channel, track, fadeSeconds = CROSSFADE_SECONDS) {
  const url = track ? track.url : null;
  channel.title = track ? track.title : null;
  if (channel.url === url) return;
  // The same sound at the phone's new address: the held copy plays on.
  if (url && channel.element && channel.element._held && !channel.element.error && nameOf(url) === nameOf(channel.url)) { channel.url = url; return; }
  startElement(channel, url, fadeSeconds);
}

/** Replaces the channel's element with a new one playing `url` from its start, or from `at` seconds, crossfading. */
function startElement(channel, url, fadeSeconds, at = 0) {
  const old = channel.element;
  channel.url = url;
  channel.element = null;
  if (channel.kind === 'music' && !at) channel.fade = fadeSeconds;
  if (old) {
    retiring.add(old);
    ramp(old, 0, fadeSeconds).then(() => endElement(old));
  }
  if (!url) return;
  const element = new Audio();
  element._name = nameOf(url);
  element._held = isHeld(url);
  element._movedAt = performance.now();
  if (at) element.addEventListener('loadedmetadata', () => { element.currentTime = at; }, { once: true });
  // Still set for music: if a self-crossfade comes too late, the track loops instead of stopping.
  element.loop = true;
  if (channel.kind === 'music') {
    element.addEventListener('timeupdate', () => crossfadeIntoStart(channel, element), { passive: true });
  }
  element.preload = 'auto';
  element.volume = 0;
  element.addEventListener('error', () => {
    const code = element.error ? element.error.code : '?';
    logError(`${channel.kind} audio failed (code ${code}): ${url}`);
  });
  element.addEventListener('playing', () => sendStatus('audio-playing'));
  element.src = sourceOf(url);
  channel.element = element;
  if (state.playing) {
    element.play().catch((error) => logError(`${channel.kind} play() rejected: ${error.message}`));
  }
  ramp(element, targetVolume(channel), fadeSeconds);
}

/** Near the end of a music track, starts it again from the beginning under a crossfade. */
function crossfadeIntoStart(channel, element) {
  if (channel.element !== element || element._ending || !state.playing || !(state.musicRepeats || isAlone())) return;
  const duration = element.duration;
  if (!(duration > 0) || !Number.isFinite(duration)) return;
  // Never more than half the track, so even a very short track keeps most of its own sound.
  const fade = Math.min(channel.fade, duration / 2);
  if (duration - element.currentTime > fade) return;
  element._ending = true;
  if (!state.musicRepeats && nextTrackAlone(channel)) return;
  startElement(channel, channel.url, fade);
}

function fadeSecondsOf(value) {
  const seconds = Number(value);
  return seconds >= 0 && seconds <= 30 && value != null ? seconds : CROSSFADE_SECONDS;
}

/** Starts or pauses both channels and the Ken Burns drift to match `state.playing`. */
function applyTransport() {
  // Pause and mute also silence tracks that are still fading out.
  if (!state.playing || state.muted) [...retiring].forEach(endElement);
  Object.values(channels).forEach((channel) => {
    const element = channel.element;
    if (!element) return;
    if (state.playing && element.paused) {
      element.play().catch((error) => logError(`${channel.kind} play() rejected: ${error.message}`));
    } else if (!state.playing && !element.paused) {
      element.pause();
    }
  });
  pictures.concat(leaving).forEach(({ kind, layer }) => {
    if (kind === 'image') layer.classList.toggle('kenburns', state.kenBurns);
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

const FADE_MS = CROSSFADE_SECONDS * 1000 + 200;
const stage = document.getElementById('stage');

/** On the TV, bottom to top. While nothing fades: the picture, or a loop over its scene's still picture. */
let pictures = [];
/** The picture being loaded. */
let incoming = null;
/** Loops fading out over their still picture. */
let leaving = [];
let settleTimer = null;

/** Ambient Animation Engine (ambient.js), if loaded. */
const ambient = (typeof AuraAmbient !== 'undefined' && AuraAmbient && AuraAmbient.createEngine)
  ? AuraAmbient.createEngine(document, window)
  : null;

function gradient(palette) {
  const colors = (palette && palette.length) ? palette : ['#000000'];
  return `linear-gradient(45deg, ${(colors.length > 1 ? colors : colors.concat(colors)).join(', ')})`;
}

function pictureOf(scene) {
  const kind = scene.video ? 'video' : scene.image ? 'image' : 'palette';
  const url = scene.video || scene.image || null;
  const key = JSON.stringify([scene.id, kind, url, kind === 'image' ? scene.animation || null : null, kind === 'palette' ? scene.palette : null]);
  return { key, kind, url, scene, layer: null, media: null, info: null, timer: null, isBroken: false, askedAt: performance.now() };
}

function topPicture() { return pictures[pictures.length - 1] || null; }

/** The still picture that shows when the loop is taken away. */
function stillUnder(id) {
  return pictures.find((p) => p.kind === 'image' && !p.isBroken && p.scene.id === id) || null;
}

function showArtwork(scene) {
  const wanted = pictureOf(scene);
  // What is here already does not care about the phone's new address.
  pictures.filter((p) => p.kind === wanted.kind && p.scene.id === scene.id && !p.isBroken && (p.isHeld || p.kind === 'image')
    && p.url !== wanted.url && nameOf(p.url) === nameOf(wanted.url)).forEach((p) => { p.url = wanted.url; p.key = wanted.key; });
  if (recovery && recovery.picture.key !== wanted.key) endRecovery();
  if (incoming && incoming.key === wanted.key) { incoming.scene = scene; return; }
  if (recovery && recovery.timer) { retryLoop(); return; }  // the phone asks for the loop that is being recovered
  if (incoming) { destroy(incoming); incoming = null; }

  const top = topPicture();
  if (top && top.key === wanted.key && !top.isBroken) { top.scene = scene; announce(top); return; }
  // Back from the loop to the still picture under it.
  if (top && top.kind === 'video' && wanted.kind === 'image') {
    const still = pictures[pictures.length - 2];
    if (still && still.key === wanted.key && !still.isBroken) {
      still.scene = scene;
      uncover(top);
      announce(still);
      return;
    }
  }
  load(wanted);
}

function load(picture) {
  incoming = picture;
  // A TV box may decode one video only: wait until the one that is fading out is gone.
  if (picture.kind === 'video' && (settleTimer || leaving.length)
      && pictures.concat(leaving).some((p) => p.kind === 'video')) return;
  const layer = document.createElement('div');
  layer.classList.add('layer');
  layer.style.background = gradient(picture.scene.palette);
  picture.layer = layer;
  stage.appendChild(layer);
  if (picture.kind === 'video') loadVideo(picture);
  else if (picture.kind === 'image') loadImage(picture);
  else { picture.info = { kind: 'palette' }; reveal(picture); }
}

function loadImage(picture) {
  const { layer, scene } = picture;
  const img = new Image();
  picture.media = img;
  img.decoding = 'async';
  img.onload = () => {
    if (incoming !== picture) return;
    picture.info = { kind: 'image', width: img.naturalWidth, height: img.naturalHeight };
    layer.style.setProperty('--kb-scale', (1.06 + Math.random() * 0.06).toFixed(3));
    layer.style.setProperty('--kb-x', `${(Math.random() * 4 - 2).toFixed(2)}%`);
    layer.style.setProperty('--kb-y', `${(Math.random() * 3 - 1.5).toFixed(2)}%`);
    whenDecoded(img, () => {
      if (incoming !== picture) return;
      // Before Ken Burns starts, so the animation drifts in step with the image.
      if (ambient && scene.animation) ambient.attach(layer, scene.animation);
      if (state.kenBurns) layer.classList.add('kenburns');
      img.style.animationPlayState = state.playing ? 'running' : 'paused';
      reveal(picture);
    });
  };
  img.onerror = () => {
    if (incoming !== picture) return;
    logError(`image failed: ${picture.url}`);
    picture.isBroken = true;
    picture.info = { kind: 'palette' };
    reveal(picture);  // the palette gradient stays visible
  };
  img.src = sourceOf(picture.url);
  layer.appendChild(img);
}

/** So that a 4K picture is not decoded in the middle of its fade. Never waits longer than a second. */
function whenDecoded(img, then) {
  if (!img.decode) { then(); return; }
  let isDone = false;
  const once = () => { if (!isDone) { isDone = true; then(); } };
  img.decode().then(once, once);
  setTimeout(once, 1000);
}

/** A loop over its still picture has a moment to be loaded whole; then it needs the phone no more. */
const HOLD_WAIT_MS = 8000;

function loadVideo(picture) {
  if (stillUnder(picture.scene.id) && !isHeld(picture.url) && canHold(picture.url) && hasPhone()) {
    picture.isWaiting = true;
    picture.timer = setTimeout(() => { if (picture.isWaiting) startVideo(picture); }, HOLD_WAIT_MS);
    refreshHeld();
    return;
  }
  startVideo(picture);
}

function startVideo(picture) {
  if (incoming !== picture) return;
  clearTimeout(picture.timer);
  picture.isWaiting = false;
  picture.isHeld = isHeld(picture.url);
  const video = document.createElement('video');
  picture.media = video;
  video.muted = true;
  video.loop = true;
  video.autoplay = true;
  video.playsInline = true;
  video.addEventListener('loadeddata', () => {
    if (incoming !== picture) return;
    clearTimeout(picture.timer);
    picture.info = { kind: 'video', width: video.videoWidth, height: video.videoHeight };
    reveal(picture);
  }, { once: true });
  video.addEventListener('error', () => {
    if (incoming !== picture && topPicture() !== picture) return;
    const reason = `code ${video.error ? video.error.code : '?'}`;
    if (stillUnder(picture.scene.id)) { loopBroke(picture, reason); return; }
    logError(`video failed (${reason}): ${picture.url}`);
    picture.isBroken = true;
    if (incoming === picture) reveal(picture);  // the palette gradient
  }, { once: true });
  if (stillUnder(picture.scene.id)) {
    const isFirstStart = !recovery || !recovery.wasShown;
    const left = FIRST_START_MS - (performance.now() - (recovery || picture).askedAt);
    picture.timer = setTimeout(() => loopBroke(picture, 'did not start'),
      isFirstStart && hasPhone() ? Math.max(1000, Math.min(LOOP_LOAD_MS, left)) : LOOP_LOAD_MS);
  }
  video.src = sourceOf(picture.url);
  picture.layer.appendChild(video);
}

/** Fades the loaded picture in over what is there. */
function reveal(picture) {
  incoming = null;
  void picture.layer.offsetWidth;  // the fade needs a drawn starting point
  picture.layer.classList.add('visible');
  pictures.push(picture);
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settle, FADE_MS);
  document.getElementById('splash').classList.add('hidden');
  if (picture.kind === 'video' && stillUnder(picture.scene.id)) watch(picture);
  announce(picture);
}

/** The newest picture covers everything: takes the others away, but a loop keeps its still picture. */
function settle() {
  settleTimer = null;
  const top = topPicture();
  const still = top && top.kind === 'video' ? stillUnder(top.scene.id) : null;
  pictures.filter((p) => p !== top && p !== still).forEach(destroy);
  pictures = still ? [still, top] : top ? [top] : [];
  // Not drawn while it is covered, which saves a weak box the work.
  if (still) still.layer.style.visibility = 'hidden';
  loadWaiting();
}

function loadWaiting() {
  if (incoming && !incoming.layer) load(incoming);
}

/** Fades a loop out, down to the still picture under it. */
function uncover(loop) {
  pictures = pictures.filter((p) => p !== loop);
  leaving.push(loop);
  const still = stillUnder(loop.scene.id);
  if (still) still.layer.style.visibility = '';
  const fade = () => {
    loop.layer.classList.remove('visible');
    setTimeout(() => {
      leaving = leaving.filter((p) => p !== loop);
      destroy(loop);
      loadWaiting();
    }, FADE_MS);
  };
  if (still) whenDecoded(still.media, fade); else fade();
}

/** Also ends the download and frees the video decoder. */
function destroy(picture) {
  clearTimeout(picture.timer);
  const { layer, media } = picture;
  if (!layer) return;
  if (ambient) ambient.detach(layer);
  if (media && picture.kind === 'video') {
    media.pause();
    media.removeAttribute('src');
    media.load();
  }
  layer.innerHTML = '';
  layer.classList.remove('visible');
  if (layer.parentNode) layer.parentNode.removeChild(layer);
}

/** Tells the phone, and the viewer if the scene is new. */
function announce(picture) {
  state.imageInfo = picture.info;
  if (followingLoop && picture.kind === 'image' && picture.scene.id === followingLoop.id) {
    // Claimed until it is on its way, so that its copy stays.
    const scene = followingLoop;
    setTimeout(() => {
      if (followingLoop !== scene) return;
      followingLoop = null;
      if (state.scene === scene) showArtwork({ ...scene, image: null });
    }, FADE_MS + 100);
  }
  showCaption(picture.scene);
  sendStatus('artwork-shown');
}

// MARK: - Loops that stop

const LOOP_LOAD_MS = 10000;
/** A loop standing still for this long gets a push, then is loaded again. */
const PUSH_MS = 3000;
const STALL_MS = 6000;
const RETRY_MS = [1000, 4000, 12000];
/** The phone gives a loop 20 seconds to begin; by then it must know. */
const FIRST_START_MS = 18000;
/** While no phone is connected nobody could serve the loop. */
const NO_PHONE_RETRY_MS = 15000;
/** After playing this long, a loop is given all its attempts again. */
const HEALTHY_MS = 120000;

/** The loop that is being brought back: { picture, attempts, timer, wasShown, askedAt, shownAt }. */
let recovery = null;
let recoveries = 0;

function endRecovery() {
  if (recovery) clearTimeout(recovery.timer);
  recovery = null;
}

/** Looks once a second whether the loop moves. */
function watch(picture) {
  const video = picture.media;
  let last = { time: video.currentTime, frames: null, tick: performance.now() };
  let movedAt = last.tick, framesSeen = 0;
  if (recovery) { recovery.wasShown = true; recovery.shownAt = movedAt; }
  const tick = () => {
    if (topPicture() !== picture) return;
    const now = performance.now();
    const quality = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    const next = { time: video.currentTime, frames: quality ? quality.totalVideoFrames : null, tick: now };
    if (next.frames !== null && last.frames !== null && next.frames > last.frames) framesSeen += 1;
    // Some decoders freeze while the clock goes on. Trust the frame counter only where it has proved to count.
    const framesStand = framesSeen >= 5 && next.frames === last.frames;
    // A page the TV had put to sleep (another input, standby) proves nothing.
    const wasAsleep = document.visibilityState === 'hidden' || now - last.tick > 4000;
    if (wasAsleep || (next.time !== last.time && !framesStand)) movedAt = now;
    last = next;
    // With a whole copy at hand there is nothing to wait for.
    if (now - movedAt > (!picture.isHeld && isHeld(picture.url) ? 1500 : STALL_MS)) { loopBroke(picture, `stalled at ${Math.round(video.currentTime)} s`); return; }
    if (now - movedAt > PUSH_MS && video.paused) video.play().catch(() => {});
    if (recovery && now - recovery.shownAt > HEALTHY_MS) endRecovery();
    picture.timer = setTimeout(tick, 1000);
  };
  picture.timer = setTimeout(tick, 1000);
}

function hasPhone() {
  try { return !context.getSenders || context.getSenders().length > 0; } catch (error) { return true; }
}

/** The loop failed to load, broke off or stands still: shows the still picture and loads the loop again. */
function loopBroke(picture, reason) {
  const wasShown = incoming !== picture;
  clearTimeout(picture.timer);
  if (wasShown) { uncover(picture); } else { incoming = null; destroy(picture); }
  if (incoming) return;  // the next picture is on its way already
  if (!recovery) recovery = { picture, attempts: 0, wasShown, askedAt: picture.askedAt };
  const isFirst = recovery.attempts === 0;
  const copy = isHeld(picture.url);
  const phone = hasPhone() || copy;
  const delay = copy && !picture.isHeld ? 50 : phone ? RETRY_MS[recovery.attempts] : NO_PHONE_RETRY_MS;
  const isTooLate = phone && !recovery.wasShown && performance.now() - recovery.askedAt + (delay || 0) > FIRST_START_MS;
  if (phone && (delay === undefined || isTooLate)) {
    endRecovery();
    logError(`video failed (${reason}): ${picture.url}`);
    return;
  }
  if (phone) recovery.attempts += 1;
  recoveries += 1;
  recovery.timer = setTimeout(retryLoop, delay);
  if (isFirst && phone) logError(`video ${reason}, loading it again: ${picture.url}`);
  else sendStatus('video-recovering');
}

function retryLoop() {
  if (!recovery || !recovery.timer) return;
  clearTimeout(recovery.timer);
  recovery.timer = null;
  load(pictureOf(recovery.picture.scene));
}

function videoStatus() {
  const top = topPicture();
  const video = top && top.kind === 'video' ? top.media : null;
  const quality = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
  return {
    state: video && !top.isBroken ? 'playing' : recovery ? 'recovering' : null,
    currentTime: video ? Math.round(video.currentTime) : null,
    readyState: video ? video.readyState : null,
    paused: video ? video.paused : null,
    frames: quality ? quality.totalVideoFrames : null,
    dropped: quality ? quality.droppedVideoFrames : null,
    recoveries,
  };
}

let captionTimer = null;
let captionedScene = null;
/** Once per scene: not again when its loop comes on or the scene is sent again. */
function showCaption(scene) {
  if (captionedScene === scene.id) return;
  captionedScene = scene.id;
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
  lastMessageAt = performance.now();
  switch (message.type) {
    case 'scene':
      alone = {};
      followingLoop = null;
      state.scene = message;
      if (message.image) state.still = { id: message.id, url: message.image };
      showArtwork(message);
      setTrack(channels.music, message.music, fadeSecondsOf(message.musicFadeSeconds));
      setTrack(channels.ambience, message.ambience);
      break;
    case 'music':
      alone.music = false;
      if (state.scene) state.scene.music = message.track || null;
      setTrack(channels.music, message.track, fadeSecondsOf(message.fadeSeconds));
      break;
    case 'mix': {
      state.volumes.music = clamp(message.music);
      state.volumes.ambience = clamp(message.ambience);
      state.muted = !!message.muted;
      state.playing = !!message.playing;
      alone.slept = false;
      state.kenBurns = message.kenBurns !== false;
      state.ambient = message.ambientAnimations === true;
      state.musicRepeats = message.musicRepeats === true;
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
    case 'next':
      planNext(message);
      break;
    case 'getStatus':
      break;
    default:
      logError(`unknown message type: ${message.type}`);
  }
  refreshHeld();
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
    video: videoStatus(),
    held: heldStatus(),
    alone: { scene: !!alone.scene, music: !!alone.music, slept: !!alone.slept },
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

context.addEventListener(cast.framework.system.EventType.SENDER_CONNECTED, () => {
  // The phone is back, and with it the loop's source.
  if (recovery && recovery.timer) { recovery.attempts = 0; retryLoop(); }
  refused = null;
  downloads.forEach((file) => { file.failures = 0; file.notBefore = 0; });
  refreshHeld();
  sendStatus('sender-connected');
});

const options = new cast.framework.CastReceiverOptions();
options.customNamespaces = { [NAMESPACE]: cast.framework.system.MessageType.JSON };
options.disableIdleTimeout = true;   // a non-media app: keep showing artwork
options.skipPlayersLoad = true;      // audio/video elements only, no media player libraries
options.statusText = 'AuraScapes';
context.start(options);
everySecond();

// For diagnostics in the Chrome remote debugger and for the receiver's unit tests.
globalThis.auraReceiver = { state, channels, handleMessage, sendStatus, ambient, pictures: () => pictures.slice(), held, next: () => next };
