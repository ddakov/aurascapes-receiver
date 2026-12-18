/*
 * AuraScapes Ambient Animation Engine for the Cast Web Receiver.
 *
 * The motion is a line-by-line port of AmbientMotion.swift (shared test values in
 * Receiver/tests/ambient.test.mjs and AmbientAnimationTests.swift), so the TV draws the
 * same snowflakes, flames and sparks as the phone for the same moment. Every motion repeats
 * exactly every `loopPeriod` seconds.
 *
 * Rendering is lightweight for Cast hardware: one requestAnimationFrame loop at 30 fps,
 * canvases only as large as each layer's region, sprites rendered once and reused, masks
 * applied by CSS (`mask-image`), and the warm glow as a CSS gradient whose opacity changes.
 * Nothing runs unless the phone turns animations on for the current scene.
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;
  const FPS = 30;
  /** Seconds from 1970 to Apple's reference date (2001-01-01), the phone's time base. */
  const APPLE_EPOCH = 978307200;

  // MARK: - Motion (port of AmbientMotion.swift)

  function hash32(seed, index, channel) {
    let h = ((seed >>> 0) ^ Math.imul(index >>> 0, 0x9E3779B1) ^ Math.imul(channel >>> 0, 0x85EBCA77)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x7FEB352D) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x846CA68B) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  function unit(seed, index, channel) {
    return hash32(seed, index, channel) / 4294967296;
  }

  function wrap(t, period) {
    const r = t % period;
    return r < 0 ? r + period : r;
  }

  const fract = (x) => x - Math.floor(x);
  const clamp = (x, lower = 0, upper = 1) => Math.min(Math.max(x, lower), upper);
  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
  }

  function noise(t, seed, channel, period, lowHz, highHz, partials = 4) {
    const time = wrap(t, period);
    const low = Math.max(1, Math.round(lowHz * period));
    const high = Math.max(low, Math.round(highHz * period));
    let sum = 0;
    let norm = 0;
    for (let j = 0; j < partials; j += 1) {
      const index = channel * 16 + j;
      const cycles = low + Math.floor(unit(seed, index, 1) * (high - low + 1));
      const phase = TAU * unit(seed, index, 2);
      const amplitude = 0.5 + 0.5 * unit(seed, index, 3);
      sum += amplitude * Math.sin(TAU * cycles * time / period + phase);
      norm += amplitude;
    }
    return norm > 0 ? sum / norm : 0;
  }

  const speedOf = (layer) => Math.max(layer.speed ?? 1, 0.05);
  const intensityOf = (layer) => clamp(layer.intensity ?? 0.6);

  function flakeCount(layer) {
    const base = layer.count ?? 150;
    return Math.max(0, Math.round(base * (0.35 + 0.65 * intensityOf(layer))));
  }

  function snowflakes(layer, t, period) {
    const time = wrap(t, period);
    const speed = speedOf(layer);
    const minSize = layer.minSize ?? 0.0010;
    const maxSize = layer.maxSize ?? 0.0040;
    const wind = layer.wind ?? 0.06;
    const intensity = intensityOf(layer);
    const margin = 0.06;
    const seed = layer.seed ?? 1;
    const count = flakeCount(layer);
    const flakes = [];
    for (let i = 0; i < count; i += 1) {
      const depth = unit(seed, i, 0);
      const size = minSize + (maxSize - minSize) * depth * depth;
      const fallSeconds = (16 - 9 * depth) / speed;
      const laps = Math.max(1, Math.round(period / fallSeconds));
      const progress = fract(unit(seed, i, 1) + laps * time / period);
      const swayCycles = Math.max(1, Math.round(period * speed / (5.5 - 2 * depth)));
      const sway = (0.004 + 0.010 * depth) * Math.sin(TAU * swayCycles * time / period + TAU * unit(seed, i, 2));
      const x = -0.1 + 1.2 * unit(seed, i, 3) + wind * (progress - 0.5) + sway;
      const y = -margin + progress * (1 + 2 * margin);
      const edgeFade = smoothstep(0, 0.05, progress) * (1 - smoothstep(0.95, 1, progress));
      const opacity = (0.40 + 0.50 * depth) * (0.5 + 0.5 * intensity) * edgeFade;
      flakes.push({ x, y, size, opacity, depth });
    }
    return flakes;
  }

  function flameTongues(layer, t, period) {
    const speed = speedOf(layer);
    const count = Math.max(1, layer.count ?? 9);
    const baseline = layer.baseline ?? { from: 0.1, to: 0.9, y: 0.8 };
    const maxHeight = layer.height ?? 0.6;
    const intensity = intensityOf(layer);
    const span = baseline.to - baseline.from;
    const seed = layer.seed ?? 1;
    const tongues = [];
    for (let j = 0; j < count; j += 1) {
      const position = (j + 0.5) / count;
      const x = baseline.from + span * position + (unit(seed, j, 0) - 0.5) * span / count * 0.6;
      const envelope = 0.45 + 0.55 * Math.sin(Math.PI * position);
      const flicker = noise(t, seed, j * 4, period, 1.1 * speed, 3.2 * speed);
      const surge = noise(t, seed, j * 4 + 1, period, 0.15 * speed, 0.45 * speed);
      const sway = noise(t, seed, j * 4 + 2, period, 0.3 * speed, 0.9 * speed);
      const height = maxHeight * envelope * clamp(0.62 + 0.22 * flicker + 0.16 * surge, 0.3, 1);
      const width = span / count * (1.3 + 0.5 * unit(seed, j, 1));
      const brightness = clamp(0.55 + 0.30 * flicker + 0.15 * surge) * intensity;
      tongues.push({ x, baseY: baseline.y, width, height, lean: 0.18 * sway, brightness });
    }
    return tongues;
  }

  function fireLevel(seed, speed, t, period) {
    const s = Math.max(speed, 0.05);
    const slow = noise(t, seed, 200, period, 0.12 * s, 0.4 * s);
    const fast = noise(t, seed, 201, period, 1.5 * s, 4.5 * s);
    return clamp(0.5 + 0.5 * (0.55 * slow + 0.45 * fast));
  }

  function flameDimming(layer, t, period) {
    return (1 - fireLevel(layer.seed ?? 1, layer.speed ?? 1, t, period)) * 0.18 * intensityOf(layer);
  }

  function glowOpacity(layer, t, period) {
    const level = fireLevel(layer.seed ?? 1, layer.speed ?? 1, t, period);
    return intensityOf(layer) * (0.35 + 0.65 * level) * 0.32;
  }

  function sparks(layer, t, period) {
    const time = wrap(t, period);
    const speed = speedOf(layer);
    const intensity = intensityOf(layer);
    const rate = (layer.rate ?? 0.35) * speed;
    const baseline = layer.baseline ?? { from: 0.25, to: 0.75, y: 0.75 };
    const maxRise = layer.height ?? 0.55;
    const minSize = layer.minSize ?? 0.0009;
    const maxSize = layer.maxSize ?? 0.0020;
    const slots = Math.max(1, Math.round(rate * period));
    const slotLength = period / slots;
    const seed = layer.seed ?? 1;
    const result = [];
    if (!(intensity > 0)) return result;
    for (let j = 0; j < slots; j += 1) {
      if (!(unit(seed, j, 0) < 0.65)) continue;
      const start = (j + unit(seed, j, 1)) * slotLength;
      const life = (1.3 + 1.3 * unit(seed, j, 2)) / speed;
      let age = time - start;
      if (age < 0) age += period;
      if (!(age < life)) continue;
      const p = age / life;
      const x0 = baseline.from + (baseline.to - baseline.from) * unit(seed, j, 3);
      const rise = maxRise * (0.5 + 0.5 * unit(seed, j, 4));
      const eased = 1 - (1 - p) * (1 - p);
      const wobble = 0.015 * Math.sin(TAU * (1.5 + 1.5 * unit(seed, j, 6)) * p + TAU * unit(seed, j, 7));
      const x = x0 + (unit(seed, j, 5) - 0.5) * 0.12 * p + wobble;
      const y = baseline.y - rise * eased;
      const size = minSize + (maxSize - minSize) * unit(seed, j, 8);
      const opacity = Math.pow(Math.sin(Math.PI * p), 0.6) * (0.6 + 0.4 * unit(seed, j, 9)) * (0.4 + 0.6 * intensity);
      result.push({ x, y, size, opacity });
    }
    return result;
  }

  // MARK: - Rendering (browser)

  function hexToRGB(hex, fallback) {
    const match = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!match) return fallback;
    const value = parseInt(match[1], 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  }

  const rgba = (rgb, a) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
  const percent = (v) => `${(v * 100).toFixed(4)}%`;

  /** Position of a 16:9 artwork drawn with `object-fit: cover` in a viewport. */
  function coverRect(viewportWidth, viewportHeight) {
    const scale = Math.max(viewportWidth / 16, viewportHeight / 9);
    const width = 16 * scale;
    const height = 9 * scale;
    return { left: (viewportWidth - width) / 2, top: (viewportHeight - height) / 2, width, height };
  }

  function createEngine(doc, win) {
    const overlays = new Map(); // layer element -> overlay
    let enabled = false;
    let running = false;
    let frameRequest = null;
    let lastFrame = 0;
    let frames = 0;
    const sprites = {};
    const reduceMotion = !!(win && win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const raf = (win && win.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : null;
    const caf = (win && win.cancelAnimationFrame) ? win.cancelAnimationFrame.bind(win) : null;

    function sprite(name, size, paint) {
      if (sprites[name] !== undefined) return sprites[name];
      const canvas = doc.createElement('canvas');
      const context = canvas.getContext ? canvas.getContext('2d') : null;
      if (!context) { sprites[name] = null; return null; }
      canvas.width = size[0];
      canvas.height = size[1];
      paint(context, size[0], size[1]);
      sprites[name] = canvas;
      return canvas;
    }

    function softDot(name, rgb, core) {
      return sprite(name, [48, 48], (context, w, h) => {
        const gradient = context.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
        gradient.addColorStop(0, rgba(rgb, 1));
        gradient.addColorStop(core, rgba(rgb, 0.85));
        gradient.addColorStop(1, rgba(rgb, 0));
        context.fillStyle = gradient;
        context.fillRect(0, 0, w, h);
      });
    }

    function flameSprite(rgb) {
      return sprite(`flame-${rgb.join('-')}`, [40, 120], (context, w, h) => {
        context.save();
        if ('filter' in context) context.filter = 'blur(4px)';
        const gradient = context.createRadialGradient(w / 2, h * 0.85, 0, w / 2, h * 0.85, 100);
        gradient.addColorStop(0, 'rgba(255, 242, 209, 1)');
        gradient.addColorStop(0.3, rgba(rgb, 1));
        gradient.addColorStop(0.65, 'rgba(255, 92, 20, 0.5)');
        gradient.addColorStop(1, rgba(rgb, 0));
        context.fillStyle = gradient;
        context.beginPath();
        context.ellipse(w / 2, h / 2, w / 2 - 4, h / 2 - 4, 0, 0, TAU);
        context.fill();
        context.restore();
      });
    }

    function setMask(element, url) {
      if (!url) return;
      const value = `url("${url}")`;
      element.style.maskImage = value;
      element.style.webkitMaskImage = value;
      element.style.maskSize = '100% 100%';
      element.style.webkitMaskSize = '100% 100%';
      element.style.maskRepeat = 'no-repeat';
      element.style.webkitMaskRepeat = 'no-repeat';
    }

    function place(element, region) {
      element.style.position = 'absolute';
      element.style.left = percent(region.x);
      element.style.top = percent(region.y);
      element.style.width = percent(region.width);
      element.style.height = percent(region.height);
    }

    function viewportBox() {
      return coverRect((win && win.innerWidth) || 1920, (win && win.innerHeight) || 1080);
    }

    /** Sizes the overlay to the artwork's cover rect and its canvases to their regions. */
    function layout(overlay) {
      const box = viewportBox();
      overlay.box = box;
      const { wrapper } = overlay;
      wrapper.style.left = `${box.left}px`;
      wrapper.style.top = `${box.top}px`;
      wrapper.style.width = `${box.width}px`;
      wrapper.style.height = `${box.height}px`;
      overlay.parts.forEach((part) => {
        part.artworkWidth = box.width;
        if (part.canvas) {
          // Drawn at the TV's CSS pixels: soft particles need no more, and it keeps the
          // per-frame fill small on Cast hardware.
          part.canvas.width = Math.max(1, Math.round(part.layer.region.width * box.width));
          part.canvas.height = Math.max(1, Math.round(part.layer.region.height * box.height));
        }
        if (part.kind === 'glow') part.element.style.background = glowBackground(part.layer, box);
      });
    }

    function glowBackground(layer, box) {
      const rgb = hexToRGB(layer.color, [255, 153, 61]);
      const center = layer.center || { x: 0.5, y: 0.5 };
      const radius = Math.max(1, (layer.radius ?? 0.5) * layer.region.width * box.width);
      return `radial-gradient(circle ${radius.toFixed(1)}px at ${percent(center.x)} ${percent(center.y)}, `
        + `${rgba(rgb, 1)}, ${rgba(rgb, 0.35)} 50%, ${rgba(rgb, 0)} 100%)`;
    }

    function makeCanvas(wrapper, layer, blend) {
      const canvas = doc.createElement('canvas');
      const context = canvas.getContext ? canvas.getContext('2d') : null;
      if (!context) return null;
      canvas.className = `ambient-${layer.effect}`;
      place(canvas, layer.region);
      if (blend) canvas.style.mixBlendMode = blend;
      setMask(canvas, layer.mask);
      wrapper.appendChild(canvas);
      return { canvas, context };
    }

    /** Builds the animation inside an artwork layer (behind nothing, above the image). */
    function attach(layerElement, animation) {
      detach(layerElement);
      if (!animation || !Array.isArray(animation.layers) || !animation.layers.length) return null;
      const period = Number(animation.loopPeriod) > 0 ? Number(animation.loopPeriod) : 60;
      const wrapper = doc.createElement('div');
      wrapper.className = 'ambient';
      wrapper.style.display = enabled && !reduceMotion ? 'block' : 'none';

      const parts = [];
      animation.layers.forEach((layer) => {
        if (!layer || !layer.region) return;
        switch (layer.effect) {
          case 'glow': {
            const element = doc.createElement('div');
            place(element, layer.region);
            element.className = 'ambient-glow';
            element.style.mixBlendMode = 'screen';
            element.style.opacity = '0';
            setMask(element, layer.mask);
            wrapper.appendChild(element);
            parts.push({ layer, kind: 'glow', element });
            break;
          }
          case 'snowfall': {
            const made = makeCanvas(wrapper, layer, null);
            if (made) parts.push({ layer, kind: 'snowfall', ...made });
            break;
          }
          case 'flame': {
            const veil = doc.createElement('div');
            place(veil, layer.region);
            veil.className = 'ambient-veil';
            veil.style.background = '#000';
            veil.style.opacity = '0';
            setMask(veil, layer.mask);
            wrapper.appendChild(veil);
            const made = makeCanvas(wrapper, layer, 'plus-lighter');
            parts.push({ layer, kind: 'flame', veil, ...(made || {}) });
            break;
          }
          case 'sparks': {
            const made = makeCanvas(wrapper, layer, 'plus-lighter');
            if (made) parts.push({ layer, kind: 'sparks', ...made });
            break;
          }
          default:
            break;
        }
      });

      layerElement.appendChild(wrapper);
      const overlay = { wrapper, parts, period, startedAt: now(), box: null };
      layout(overlay);
      overlays.set(layerElement, overlay);
      listenForResize();
      draw(overlay, now());
      schedule();
      return overlay;
    }

    /** Removes the layer's animation; with `expected`, only if that overlay is still there. */
    function detach(layerElement, expected) {
      const overlay = overlays.get(layerElement);
      if (!overlay || (expected && overlay !== expected)) return;
      overlays.delete(layerElement);
      if (overlay.wrapper.parentNode && overlay.wrapper.parentNode.removeChild) {
        overlay.wrapper.parentNode.removeChild(overlay.wrapper);
      }
      if (!overlays.size) stop();
    }

    function now() {
      return Date.now() / 1000 - APPLE_EPOCH;
    }

    let listeningForResize = false;
    function listenForResize() {
      if (listeningForResize || !win || !win.addEventListener) return;
      listeningForResize = true;
      win.addEventListener('resize', () => {
        overlays.forEach((overlay) => { layout(overlay); draw(overlay, now()); });
      });
    }

    function drawSnow(part, t, period, fade) {
      const { canvas, context, layer } = part;
      context.clearRect(0, 0, canvas.width, canvas.height);
      const crisp = softDot('snow-crisp', [240, 247, 255], 0.45);
      const soft = softDot('snow-soft', [240, 247, 255], 0.08);
      snowflakes(layer, t, period).forEach((flake) => {
        const diameter = Math.max(1, flake.size * part.artworkWidth);
        context.globalAlpha = clamp(flake.opacity * fade);
        const image = flake.depth > 0.72 ? soft : crisp;
        if (image) {
          context.drawImage(image, flake.x * canvas.width - diameter / 2, flake.y * canvas.height - diameter / 2, diameter, diameter);
        }
      });
      context.globalAlpha = 1;
    }

    function drawFlames(part, t, period, fade) {
      const { layer } = part;
      if (part.veil) part.veil.style.opacity = (flameDimming(layer, t, period) * fade).toFixed(3);
      if (!part.context) return;
      const { canvas, context } = part;
      context.clearRect(0, 0, canvas.width, canvas.height);
      const image = flameSprite(hexToRGB(layer.color, [255, 179, 71]));
      if (!image) return;
      context.globalCompositeOperation = 'lighter';
      flameTongues(layer, t, period).forEach((tongue) => {
        const width = tongue.width * canvas.width;
        const height = tongue.height * canvas.height;
        context.save();
        context.globalAlpha = clamp(tongue.brightness * fade);
        context.translate(tongue.x * canvas.width, tongue.baseY * canvas.height);
        context.rotate(tongue.lean);
        context.drawImage(image, -width / 2, -height, width, height);
        context.restore();
      });
      context.globalCompositeOperation = 'source-over';
      context.globalAlpha = 1;
    }

    function drawSparks(part, t, period, fade) {
      const { canvas, context, layer } = part;
      context.clearRect(0, 0, canvas.width, canvas.height);
      const ember = softDot(`ember-${layer.color || ''}`, hexToRGB(layer.color, [255, 199, 115]), 0.22);
      if (!ember) return;
      context.globalCompositeOperation = 'lighter';
      sparks(layer, t, period).forEach((spark) => {
        const diameter = Math.max(2, spark.size * part.artworkWidth * 2.5);
        context.globalAlpha = clamp(spark.opacity * fade);
        context.drawImage(ember, spark.x * canvas.width - diameter / 2, spark.y * canvas.height - diameter / 2, diameter, diameter);
      });
      context.globalCompositeOperation = 'source-over';
      context.globalAlpha = 1;
    }

    function draw(overlay, t) {
      const fade = clamp((t - overlay.startedAt) / 2.5);
      overlay.parts.forEach((part) => {
        switch (part.kind) {
          case 'glow':
            part.element.style.opacity = (glowOpacity(part.layer, t, overlay.period) * fade).toFixed(3);
            break;
          case 'snowfall':
            drawSnow(part, t, overlay.period, fade);
            break;
          case 'flame':
            drawFlames(part, t, overlay.period, fade);
            break;
          case 'sparks':
            drawSparks(part, t, overlay.period, fade);
            break;
          default:
            break;
        }
      });
    }

    function tick(timestamp) {
      frameRequest = null;
      if (!shouldRun()) return;
      // 30 fps: smooth for slow, soft motion and half the work of 60 fps.
      if (!lastFrame || timestamp - lastFrame >= 1000 / FPS - 2) {
        lastFrame = timestamp;
        const t = now();
        overlays.forEach((overlay) => draw(overlay, t));
        frames += 1;
      }
      schedule();
    }

    function shouldRun() {
      return enabled && running && !reduceMotion && overlays.size > 0;
    }

    function schedule() {
      if (frameRequest !== null || !raf || !shouldRun()) return;
      frameRequest = raf(tick);
    }

    function stop() {
      if (frameRequest !== null && caf) caf(frameRequest);
      frameRequest = null;
      lastFrame = 0;
    }

    function setEnabled(value) {
      enabled = !!value;
      overlays.forEach((overlay) => { overlay.wrapper.style.display = enabled && !reduceMotion ? 'block' : 'none'; });
      if (shouldRun()) schedule(); else stop();
    }

    function setRunning(value) {
      running = !!value;
      if (shouldRun()) schedule(); else stop();
    }

    function status() {
      return {
        enabled,
        running: shouldRun(),
        reduceMotion,
        overlays: overlays.size,
        layers: Array.from(overlays.values()).reduce((n, o) => n + o.parts.length, 0),
        frames,
      };
    }

    const overlayFor = (layerElement) => overlays.get(layerElement) || null;

    return { attach, detach, overlayFor, setEnabled, setRunning, status, coverRect };
  }

  root.AuraAmbient = {
    hash32, unit, wrap, noise, flakeCount, snowflakes, flameTongues, fireLevel, flameDimming,
    glowOpacity, sparks, coverRect, createEngine, APPLE_EPOCH,
  };
})(globalThis);
