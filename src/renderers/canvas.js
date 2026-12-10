import { createFlightEngine } from '../animation/flight-engine.js';
import { getTheme } from '../themes.js';
import { createRgbAtmosphere } from './rgb-atmosphere.js';

// Stars drift past the edges and wrap; the margin hides the jump even while
// the pointer shifts the whole field.
const WRAP_MARGIN = 40;
// Base stars drift slowly to the right, nearer ones a little faster.
const BASE_DRIFT = 7;
// Retro scrolls three parallax layers to the left, like a side-scroller sky.
const RETRO_SCROLL = Object.freeze([5, 11, 20]);
const RETRO_LAYER_LIGHT = Object.freeze([0.5, 0.75, 1]);
// 4x4 ordered-dither thresholds for the Retro sky.
const BAYER = Uint8Array.of(0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5);
const RETRO_SKY_LEVELS = 5;

function createCanvas(className) {
  const canvas = document.createElement('canvas');
  canvas.className = `scene-canvas ${className}`;
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}

function parseColor(color) {
  return color.split(',').map(Number);
}

// A soft halo, drawn once per star color and stamped under bright stars.
function createGlowSprite(color) {
  const size = 48;
  const sprite = document.createElement('canvas');
  sprite.width = size;
  sprite.height = size;
  const context = sprite.getContext('2d');
  const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, `rgba(${color},0.5)`);
  gradient.addColorStop(0.22, `rgba(${color},0.2)`);
  gradient.addColorStop(1, `rgba(${color},0)`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  return sprite;
}

function randomStar(theme, width, height) {
  const star = {
    y: Math.random() * height,
    depth: 0.25 + Math.random() * 0.75,
    phase: Math.random() * Math.PI * 2,
    speed: 0.35 + Math.random() * 1.2,
    color: theme.starColors[Math.floor(Math.random() * theme.starColors.length)],
  };
  if (theme.id === 'rgb') {
    star.x = Math.random() * width;
    star.size = 0.6 + Math.random() * 2.2;
    star.opacity = 0.28 + Math.random() * 0.58;
    star.flare = Math.random() < 0.032;
    return star;
  }
  // Like a real sky: a few bright stars over a great many faint ones.
  star.magnitude = Math.random() ** 2.2;
  star.x = Math.random() * (width + WRAP_MARGIN * 2) - WRAP_MARGIN;
  star.size = 0.75 + star.magnitude * 2;
  star.opacity = 0.34 + star.magnitude * 0.6;
  star.layer = star.depth < 0.5 ? 0 : star.depth < 0.8 ? 1 : 2;
  return star;
}

export async function mountCanvasRenderer(context, themeId = 'base') {
  if (globalThis.__JPD_TEST_HOOKS__?.canvasInitFailure) {
    throw new Error('Forced Canvas initialization failure');
  }

  const theme = getTheme(themeId);
  const backgroundCanvas = createCanvas('scene-canvas-background');
  const foregroundCanvas = createCanvas('scene-canvas-foreground');
  const flightLayer = document.createElement('div');
  flightLayer.className = 'flight-layer';
  flightLayer.setAttribute('aria-hidden', 'true');
  context.container.append(backgroundCanvas, foregroundCanvas, flightLayer);

  const background = backgroundCanvas.getContext('2d');
  const foreground = foregroundCanvas.getContext('2d');
  if (!background || !foreground) throw new Error('Canvas 2D is unavailable');

  const abortController = new AbortController();
  const { signal } = abortController;
  const reducedMotion = context.motion.reducedMotion;
  const rgbAtmosphere = theme.id === 'rgb' ? createRgbAtmosphere(reducedMotion) : null;
  const backgroundColor = parseColor(theme.backgroundRgb);
  const nebulaColors = theme.nebula.map(parseColor);
  const glowSprites = new Map();
  const flightEngine = createFlightEngine({
    layer: flightLayer,
    theme: theme.id,
    assetBase: context.assetBase,
    reducedMotion,
    initialDelay: globalThis.__JPD_TEST_HOOKS__?.immediateFlight ? 0 : undefined,
  });

  let width = 1;
  let height = 1;
  let pixelRatio = 1;
  // Retro draws on a coarse grid; one of its pixels spans this many CSS pixels.
  let pixelSize = 1;
  let retroSky = null;
  let logoWidth = 1;
  let stars = [];
  let shootingStars = [];
  let rafId = 0;
  let lastTime = performance.now();
  let elapsed = 0;
  let nebulaElapsed = Infinity;
  let shootingElapsed = 0;
  let shootingCooldown = theme.id === 'rgb' ? 0.45 : 1.2;
  let disposed = false;
  let firstFrameResolve;
  let firstFrameReject;
  const firstFrame = new Promise((resolve, reject) => {
    firstFrameResolve = resolve;
    firstFrameReject = reject;
  });

  const pointer = {
    x: 0,
    y: 0,
    targetX: 0,
    targetY: 0,
  };
  const mouseTarget = { x: 0, y: 0 };

  function configureCanvas(canvas, renderingContext) {
    // Round up so the coarse Retro grid still covers the last partial pixel.
    canvas.width = Math.max(1, Math.ceil(width * pixelRatio - 0.001));
    canvas.height = Math.max(1, Math.ceil(height * pixelRatio - 0.001));
    canvas.style.width = `${canvas.width / pixelRatio}px`;
    canvas.style.height = `${canvas.height / pixelRatio}px`;
    renderingContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  }

  function resize() {
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    logoWidth = context.logo.offsetWidth;
    pixelSize = theme.id === 'retro' ? (width >= 900 ? 4 : 3) : 1;
    pixelRatio = theme.id === 'retro'
      ? 1 / pixelSize
      : theme.starShape === 'pixel'
        ? 1
        : Math.min(window.devicePixelRatio || 1, context.quality.dprLimit);
    configureCanvas(backgroundCanvas, background);
    configureCanvas(foregroundCanvas, foreground);
    const portraitCompact = height > width && width < 1200;
    const scale = width <= 480 || portraitCompact ? 0.3 : width <= 1200 ? 0.4 : 1;
    const count = Math.max(160, Math.round(theme.starCount * scale));
    stars = Array.from({ length: count }, () => randomStar(theme, width, height));
    nebulaElapsed = Infinity;
  }

  // Slowly wandering cloud centers, shared by the smooth and dithered skies.
  function nebulaCenter(index) {
    const [anchorX, anchorY] = theme.nebulaAnchors[index % theme.nebulaAnchors.length];
    const phase = index * 2.39 + elapsed * (reducedMotion ? 0 : 0.018);
    return {
      x: width * anchorX + Math.sin(phase) * width * 0.07,
      y: height * anchorY + Math.cos(phase * 0.77) * height * 0.07,
    };
  }

  function drawNebula() {
    if (theme.id === 'retro') {
      drawRetroNebula();
      return;
    }
    background.save();
    background.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    background.clearRect(0, 0, width, height);
    background.fillStyle = theme.background;
    background.fillRect(0, 0, width, height);
    const radius = Math.max(width, height) * theme.nebulaRadius;
    theme.nebula.forEach((color, index) => {
      let { x, y } = nebulaCenter(index);
      if (theme.starShape === 'pixel') {
        x = Math.round(x / 8) * 8;
        y = Math.round(y / 8) * 8;
      }
      const gradient = background.createRadialGradient(x, y, 0, x, y, radius);
      const alpha = theme.nebulaAlpha;
      gradient.addColorStop(0, `rgba(${color},${alpha})`);
      gradient.addColorStop(0.42, `rgba(${color},${alpha * 0.38})`);
      gradient.addColorStop(1, `rgba(${color},0)`);
      background.fillStyle = gradient;
      background.fillRect(0, 0, width, height);
    });
    background.restore();
  }

  // The Retro sky has no smooth gradients: each cloud is cut into a few flat
  // bands, and an ordered dither pattern blends one band into the next.
  function drawRetroNebula() {
    const columns = backgroundCanvas.width;
    const rows = backgroundCanvas.height;
    if (!retroSky || retroSky.width !== columns || retroSky.height !== rows) {
      retroSky = background.createImageData(columns, rows);
    }
    const data = retroSky.data;
    const radius = Math.max(columns, rows) * theme.nebulaRadius;
    const clouds = nebulaColors.map((color, index) => {
      const center = nebulaCenter(index);
      return { color, x: center.x / pixelSize, y: center.y / pixelSize };
    });
    let offset = 0;
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < columns; x += 1) {
        const threshold = (BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
        let red = backgroundColor[0];
        let green = backgroundColor[1];
        let blue = backgroundColor[2];
        for (const cloud of clouds) {
          const distance = Math.hypot(x - cloud.x, y - cloud.y) / radius;
          if (distance >= 1) continue;
          const density = (1 - distance) * (1 - distance);
          const band = Math.floor(density * RETRO_SKY_LEVELS + threshold) / RETRO_SKY_LEVELS;
          const alpha = band * theme.nebulaAlpha;
          red += (cloud.color[0] - red) * alpha;
          green += (cloud.color[1] - green) * alpha;
          blue += (cloud.color[2] - blue) * alpha;
        }
        data[offset] = red;
        data[offset + 1] = green;
        data[offset + 2] = blue;
        data[offset + 3] = 255;
        offset += 4;
      }
    }
    background.putImageData(retroSky, 0, 0);
  }

  function spawnShootingStar() {
    if (shootingStars.length >= (theme.id === 'rgb' ? 5 : 3)) return;
    const angle = Math.PI * (0.16 + Math.random() * 0.18);
    const rightward = Math.random() > 0.5;
    const speed = 480 + Math.random() * 260;
    shootingStars.push({
      x: rightward ? -100 : width + 100,
      y: -40 + Math.random() * height * 0.42,
      vx: Math.cos(angle) * speed * (rightward ? 1 : -1),
      vy: Math.sin(angle) * speed,
      age: 0,
      life: 0.8 + Math.random() * (theme.id === 'rgb' ? 0.8 : 0.65),
      length: (theme.id === 'rgb' ? 88 : 65) + Math.random() * 110,
      color: theme.starColors[Math.floor(Math.random() * theme.starColors.length)],
    });
  }

  function updateAndDrawShootingStars(delta) {
    if (reducedMotion) return;
    shootingElapsed += delta;
    if (shootingElapsed >= shootingCooldown) {
      shootingElapsed = 0;
      spawnShootingStar();
      shootingCooldown = theme.id === 'rgb'
        ? 0.5 + Math.random() * 1.25
        : 1.1 + Math.random() * 2.4;
    }
    foreground.save();
    foreground.globalCompositeOperation = 'lighter';
    shootingStars = shootingStars.filter((star) => {
      star.age += delta;
      star.x += star.vx * delta;
      star.y += star.vy * delta;
      if (star.age >= star.life) return false;
      const alpha = Math.sin((star.age / star.life) * Math.PI) * 0.58;
      const speed = Math.hypot(star.vx, star.vy);
      const dx = (star.vx / speed) * star.length;
      const dy = (star.vy / speed) * star.length;
      if (theme.id === 'retro') {
        drawPixelStreak(star, dx, dy, alpha);
        return true;
      }
      const gradient = foreground.createLinearGradient(star.x, star.y, star.x - dx, star.y - dy);
      if (theme.id === 'rgb') {
        gradient.addColorStop(0, `rgba(${star.color},${Math.min(0.92, alpha * 1.5)})`);
        gradient.addColorStop(0.16, `rgba(255,255,255,${alpha * 0.68})`);
        gradient.addColorStop(1, `rgba(${star.color},0)`);
        foreground.shadowColor = `rgba(${star.color},${alpha * 0.8})`;
        foreground.shadowBlur = 9;
      } else {
        gradient.addColorStop(0, `rgba(225,232,255,${alpha})`);
        gradient.addColorStop(1, 'rgba(130,150,190,0)');
      }
      foreground.strokeStyle = gradient;
      foreground.lineWidth = theme.id === 'rgb' ? 2.4 : 1.5;
      foreground.beginPath();
      foreground.moveTo(star.x, star.y);
      foreground.lineTo(star.x - dx, star.y - dy);
      foreground.stroke();
      foreground.shadowBlur = 0;
      return true;
    });
    foreground.restore();
  }

  // A shooting star on the coarse grid: whole pixels that fade in steps.
  function drawPixelStreak(star, dx, dy, alpha) {
    const steps = Math.max(3, Math.round(star.length / (pixelSize * 2)));
    for (let step = 0; step < steps; step += 1) {
      const fade = Math.ceil((1 - step / steps) * 4) / 4;
      foreground.fillStyle = `rgba(225,232,255,${alpha * fade})`;
      foreground.fillRect(
        Math.round((star.x - (dx * step) / steps) / pixelSize) * pixelSize,
        Math.round((star.y - (dy * step) / steps) / pixelSize) * pixelSize,
        pixelSize,
        pixelSize,
      );
    }
  }

  function glowSprite(color) {
    if (!glowSprites.has(color)) glowSprites.set(color, createGlowSprite(color));
    return glowSprites.get(color);
  }

  function drawStars(delta) {
    foreground.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    foreground.clearRect(0, 0, width, height);
    const automaticX = reducedMotion ? 0 : Math.sin(elapsed * 0.105) * 42;
    const automaticY = reducedMotion ? 0 : Math.sin(elapsed * 0.14) * 32;
    const tilt = context.deviceTilt.getInput();
    pointer.targetX = tilt.active ? tilt.x : mouseTarget.x;
    pointer.targetY = tilt.active ? tilt.y : mouseTarget.y;
    pointer.x += (pointer.targetX - pointer.x) * Math.min(1, delta * 4.8);
    pointer.y += (pointer.targetY - pointer.y) * Math.min(1, delta * 4.8);
    const px = pointer.x + automaticX;
    const py = pointer.y + automaticY;
    rgbAtmosphere?.draw(foreground, { width, height, elapsed, delta, pointer, logoWidth });
    if (theme.id === 'rgb') drawRgbStars(px, py);
    else if (theme.id === 'retro') drawRetroStars(delta, px, py);
    else drawBaseStars(delta, px, py);
    updateAndDrawShootingStars(delta);
  }

  function drawBaseStars(delta, px, py) {
    const span = width + WRAP_MARGIN * 2;
    for (const star of stars) {
      if (!reducedMotion) {
        star.x += delta * BASE_DRIFT * star.depth;
        if (star.x > width + WRAP_MARGIN) star.x -= span;
      }
      const x = star.x - px * star.depth * 0.055;
      const y = star.y - py * star.depth * 0.055;
      // Bright stars scintillate more than faint ones.
      const twinkle = Math.sin(elapsed * star.speed + star.phase);
      const opacity = Math.max(0.1, star.opacity + twinkle * (0.08 + star.magnitude * 0.12));
      const radius = Math.max(0.35, star.size * (0.62 + star.depth * 0.55) * 0.5);
      if (star.magnitude > 0.6) {
        const reach = radius * (2.5 + star.magnitude * 4.5);
        foreground.globalAlpha = opacity * star.magnitude;
        foreground.drawImage(glowSprite(star.color), x - reach, y - reach, reach * 2, reach * 2);
        foreground.globalAlpha = 1;
      }
      foreground.fillStyle = `rgba(${star.color},${opacity})`;
      foreground.beginPath();
      foreground.arc(x, y, radius, 0, Math.PI * 2);
      foreground.fill();
      if (star.magnitude > 0.92) {
        // The brightest few throw a faint four-point flare.
        const reach = radius * (3.5 + twinkle);
        foreground.fillStyle = `rgba(${star.color},${opacity * 0.26})`;
        foreground.fillRect(x - reach, y - 0.5, reach * 2, 1);
        foreground.fillRect(x - 0.5, y - reach, 1, reach * 2);
      }
    }
  }

  function drawRetroStars(delta, px, py) {
    const span = width + WRAP_MARGIN * 2;
    for (const star of stars) {
      if (!reducedMotion) {
        star.x -= delta * RETRO_SCROLL[star.layer];
        if (star.x < -WRAP_MARGIN) star.x += span;
      }
      const x = Math.round((star.x - px * star.depth * 0.055) / pixelSize) * pixelSize;
      const y = Math.round((star.y - py * star.depth * 0.055) / pixelSize) * pixelSize;
      // Sprites have no soft twinkle: stars step between a few fixed levels.
      const twinkle = Math.sin(elapsed * star.speed + star.phase);
      const blink = twinkle > 0.2 ? 1 : twinkle > -0.6 ? 0.75 : 0.5;
      const light = RETRO_LAYER_LIGHT[star.layer] * (0.5 + star.magnitude * 0.5) * blink;
      const level = Math.max(0.25, Math.round(light * 4) / 4);
      foreground.fillStyle = `rgba(${star.color},${level})`;
      foreground.fillRect(x, y, pixelSize, pixelSize);
      if (star.magnitude > 0.72 && star.layer === 2 && twinkle > 0.2) {
        // A bright star at full strength grows into a small plus sign.
        foreground.fillStyle = `rgba(${star.color},${level * 0.5})`;
        foreground.fillRect(x - pixelSize, y, pixelSize, pixelSize);
        foreground.fillRect(x + pixelSize, y, pixelSize, pixelSize);
        foreground.fillRect(x, y - pixelSize, pixelSize, pixelSize);
        foreground.fillRect(x, y + pixelSize, pixelSize, pixelSize);
      }
    }
  }

  function drawRgbStars(px, py) {
    const horizon = rgbAtmosphere.horizon(height);
    for (const star of stars) {
      let x = star.x - px * star.depth * 0.055;
      let y = star.y - py * star.depth * 0.055;
      let opacity = Math.max(0.12, star.opacity + Math.sin(elapsed * star.speed + star.phase) * 0.14);
      let size = star.size * (0.62 + star.depth * 0.55);
      let visibility = 1;
      let depth = 0;
      if (!reducedMotion) {
        depth = (star.depth + rgbAtmosphere.travel * 0.055) % 1;
        const projection = 0.25 + 0.55 / (1.2 - depth);
        x = width / 2 + (star.x - width / 2) * projection - px * depth * 0.055;
        y = height / 2 + (star.y - height / 2) * projection - py * depth * 0.055;
        visibility = Math.min(1, depth / 0.06, (1 - depth) / 0.09);
        size *= Math.min(1.5, projection);
      }
      // Stars belong to the sky: they dim as they sink below the grid's horizon.
      visibility *= 1 - 0.72 * Math.min(1, Math.max(0, (y - horizon) / (height * 0.06)));
      opacity *= visibility;
      if (star.flare && depth > 0.65) {
        foreground.strokeStyle = `rgba(${star.color},${opacity * 0.32})`;
        foreground.lineWidth = 1;
        foreground.beginPath();
        foreground.moveTo(x, y);
        foreground.lineTo(x - (x - width / 2) * depth * 0.045, y - (y - height / 2) * depth * 0.045);
        foreground.stroke();
      }
      foreground.fillStyle = `rgba(${star.color},${opacity})`;
      x = Math.round(x / 2) * 2;
      y = Math.round(y / 2) * 2;
      const pixel = Math.max(1, Math.round(size));
      foreground.fillRect(x, y, pixel, pixel);
      if (star.flare) {
        const flare = Math.max(0, (Math.sin(elapsed * star.speed * 1.7 + star.phase) - 0.68) / 0.32) * visibility;
        if (flare > 0) {
          const reach = Math.max(2, Math.round(pixel * (2 + flare * 2)));
          foreground.fillStyle = `rgba(255,44,236,${flare * 0.2})`;
          foreground.fillRect(x - reach - 1, y, reach * 2 + pixel, 1);
          foreground.fillStyle = `rgba(0,235,255,${flare * 0.2})`;
          foreground.fillRect(x - reach + 1, y, reach * 2 + pixel, 1);
          foreground.fillStyle = `rgba(${star.color},${flare * 0.48})`;
          foreground.fillRect(x - reach, y, reach * 2 + pixel, 1);
          foreground.fillRect(x, y - reach, 1, reach * 2 + pixel);
        }
      }
    }
  }

  function updateLogo() {
    if (context.coarsePointer || !context.motion.pointerParallax) {
      context.logo.style.transform = 'translate(-50%, -50%)';
      return;
    }
    const ratio = width <= 820 ? 0.02 : width <= 1200 ? 0.04 : 0.065;
    const x = -pointer.x * ratio;
    const y = -pointer.y * ratio;
    context.logo.style.transform = `translate(calc(-50% + ${x.toFixed(2)}px), calc(-50% + ${y.toFixed(2)}px))`;
  }

  function renderFrame(now) {
    if (disposed || document.hidden) return;
    try {
      const delta = globalThis.__JPD_TEST_HOOKS__?.freezeScene
        ? 0
        : Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      elapsed += delta;
      nebulaElapsed += delta;
      if (nebulaElapsed >= (reducedMotion ? 4 : theme.id === 'retro' ? 0.25 : 0.1)) {
        drawNebula();
        nebulaElapsed = 0;
      }
      drawStars(delta);
      flightEngine.update(delta, elapsed);
      flightEngine.drawParticles(foreground, { pixelGrid: theme.id === 'retro' ? pixelSize : 2 });
      updateLogo();
      firstFrameResolve?.();
      firstFrameResolve = null;
      firstFrameReject = null;
      rafId = requestAnimationFrame(renderFrame);
    } catch (error) {
      firstFrameReject?.(error);
      firstFrameResolve = null;
      firstFrameReject = null;
      context.onFatal?.('init-failed', error);
    }
  }

  function onPointerMove(event) {
    if (!context.motion.pointerParallax || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
    mouseTarget.x = event.clientX - width / 2;
    mouseTarget.y = event.clientY - height / 2;
  }

  function onVisibilityChange() {
    if (document.hidden) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    } else if (!disposed && !rafId) {
      lastTime = performance.now();
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  resize();
  drawNebula();
  window.addEventListener('resize', resize, { signal });
  document.addEventListener('pointermove', onPointerMove, { signal });
  document.addEventListener('pointerleave', () => {
    mouseTarget.x = 0;
    mouseTarget.y = 0;
  }, { signal });
  document.addEventListener('visibilitychange', onVisibilityChange, { signal });
  if (rgbAtmosphere) context.logo.addEventListener('click', rgbAtmosphere.pulse, { signal });
  rafId = requestAnimationFrame(renderFrame);
  await firstFrame;

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(rafId);
      abortController.abort();
      flightEngine.dispose();
      backgroundCanvas.remove();
      foregroundCanvas.remove();
      flightLayer.remove();
      context.logo.style.transform = 'translate(-50%, -50%)';
    },
    getDiagnostics() {
      return {
        theme: theme.id,
        reducedMotion,
        starCount: stars.length,
        shootingStarCount: shootingStars.length,
        parallaxTarget: { x: pointer.targetX, y: pointer.targetY },
        ...(rgbAtmosphere ? { atmosphere: rgbAtmosphere.getDiagnostics() } : {}),
        flight: flightEngine.getDiagnostics(),
      };
    },
    spawnFlyby(type) {
      return flightEngine.spawn(type);
    },
  };
}
