import * as THREE from 'three';
import { distributeStarCount, clampStarCount } from '../core/stars.js';
import { createNebulaTexture } from './nebula.js';
import {
  createBlackHolePass as createBlackHoleCompositor,
  disposeBlackHolePass,
  fitBlackHoleToLogo,
  measureBlackHoleLens,
  renderBlackHolePass,
  resizeBlackHolePass,
  updateBlackHolePass,
} from './black-hole.js';

const STAR_LAYER_SHAPES = Object.freeze([
  { size: 1.15, farZ: -3800, nearZ: 560, spread: 3000, parallax: 0.04, speed: 0.62 },
  { size: 1.65, farZ: -3050, nearZ: 660, spread: 2700, parallax: 0.09, speed: 0.9 },
  { size: 2.25, farZ: -2150, nearZ: 780, spread: 2350, parallax: 0.16, speed: 1.22 },
]);

const IDLE_FLIGHT_INTENSITY = 0.82;
const POINTER_FLIGHT_INTENSITY = 0.26;
const POINTER_ACTIVITY_HOLD_MS = 1100;
// The sky keeps flying past the black hole, a little calmer, and slowly
// wheels around it. Each star layer turns at its own rate for depth.
const BLACK_HOLE_FLIGHT_SCALE = 0.64;
const BLACK_HOLE_SWIRL_RATE = 0.016;
const STAR_LAYER_SWIRL = Object.freeze([0.7, 1, 1.35]);
// Mostly cool whites with a few warm giants; red stays rare so it reads as an accent.
const STAR_TINTS = Object.freeze([
  { below: 0.44, color: [0.78, 0.85, 1] },
  { below: 0.7, color: [1, 0.97, 0.92] },
  { below: 0.87, color: [1, 0.87, 0.64] },
  { below: 0.95, color: [1, 0.68, 0.46] },
  { below: Infinity, color: [1, 0.44, 0.38] },
]);
// Each cloud blends from its body color to an accent in its thinner gas.
// The fifth cloud sits behind the logo, so it stays cool against the red mark.
const NEBULA_PALETTE = Object.freeze([
  { body: '196,30,92', accent: '112,44,176' },
  { body: '24,128,152', accent: '44,72,176' },
  { body: '96,48,186', accent: '176,40,124' },
  { body: '190,80,30', accent: '170,32,76' },
  { body: '58,66,190', accent: '120,46,176' },
  { body: '26,134,140', accent: '70,56,180' },
]);
const NEBULA_ANCHORS = [
  [0.14, 0.24], [0.83, 0.72], [0.18, 0.8],
  [0.85, 0.18], [0.48, 0.4], [0.58, 0.9],
];

function webglError(reason, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.fallbackReason = reason;
  return error;
}

function damp(current, target, lambda, delta) {
  return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * delta));
}

export async function mount(context) {
  const hooks = globalThis.__JPD_TEST_HOOKS__ || {};
  if (hooks.webglUnavailable) {
    throw webglError('webgl-unavailable', 'Forced WebGL2 unavailability');
  }

  const canvas = document.createElement('canvas');
  canvas.id = 'webgl-canvas';
  canvas.className = 'scene-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  context.container.append(canvas);

  let gl;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: context.quality.antialias,
      depth: true,
      powerPreference: 'high-performance',
      premultipliedAlpha: true,
    });
  } catch (error) {
    canvas.remove();
    throw webglError('webgl-unavailable', 'WebGL2 context creation threw an error', error);
  }
  if (!gl) {
    canvas.remove();
    throw webglError('webgl-unavailable', 'WebGL2 is unavailable');
  }

  const abortController = new AbortController();
  const { signal } = abortController;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(63, window.innerWidth / window.innerHeight, 1, 5000);
  camera.position.z = 980;
  const clock = new THREE.Clock();
  const starLayers = [];
  const nebulaSprites = [];
  const celestialEvents = [];
  const pointerTarget = new THREE.Vector2();
  const pointerCurrent = new THREE.Vector2();
  const mouseTarget = new THREE.Vector2();
  const blackHole = createBlackHoleCompositor(context.motion.reducedMotion, {
    samples: context.quality.antialias ? 4 : 0,
  });
  const baseWeights = [...context.quality.starCounts];
  let currentStarCount = baseWeights.reduce((sum, count) => sum + count, 0);
  let renderer;
  let celestialCanvas;
  let celestialContext;
  let rafId = 0;
  let restoreRafId = 0;
  let disposed = false;
  let recovering = false;
  let fatalReported = false;
  let restoreTimeout = 0;
  let simulatedRestoreTimeout = 0;
  let lastContextLossAt = null;
  let pointerActiveUntil = 0;
  let mouseActiveUntil = 0;
  let interactionBlend = 0;
  let flightIntensity = context.motion.automaticFlight ? IDLE_FLIGHT_INTENSITY : 0;
  let flightDistance = 0;
  let holePresence = 0;
  let swirlAngle = 0;
  let logoFollow = 1;
  let elapsed = 0;
  let nextCelestialAt = 2 + Math.random() * 2;
  let framesForQuality = 0;
  let qualityWindowStarted = performance.now();
  let qualityReduced = false;

  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      context: gl,
      alpha: true,
      antialias: context.quality.antialias,
      powerPreference: 'high-performance',
    });
    renderer.debug.checkShaderErrors = true;
    renderer.setPixelRatio(context.quality.pixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    // Star and cloud colors are authored in display space and written as-is,
    // both to the canvas and to the black hole's scene texture.
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.setClearColor(0x03020a, 0);

    createStars(currentStarCount);
    createNebula();
    createCelestialOverlay();
    resizeBlackHole();

    if (hooks.webglInitFailure) {
      throw new Error('Forced WebGL initialization failure');
    }

    renderer.compile(scene, camera);
    renderer.compile(blackHole.scene, blackHole.camera);
    await renderFirstFrame();
  } catch (error) {
    cleanup();
    if (error?.fallbackReason) throw error;
    throw webglError('init-failed', 'WebGL initialization or first frame failed', error);
  }

  window.addEventListener('resize', onResize, { signal });
  document.addEventListener('pointermove', onPointerMove, { signal });
  document.addEventListener('pointerleave', resetPointer, { signal });
  document.addEventListener('visibilitychange', onVisibilityChange, { signal });
  context.logo.addEventListener('click', onLogoClick, { signal });
  canvas.addEventListener('webglcontextlost', onContextLost, { signal });
  canvas.addEventListener('webglcontextrestored', onContextRestored, { signal });
  clock.start();
  clock.getDelta();
  rafId = requestAnimationFrame(animate);

  function createStarLayer(layerShape, count, index) {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const randoms = new Float32Array(count);
    const brightnesses = new Float32Array(count);

    for (let star = 0; star < count; star += 1) {
      const offset = star * 3;
      positions[offset] = THREE.MathUtils.randFloatSpread(layerShape.spread);
      positions[offset + 1] = THREE.MathUtils.randFloatSpread(layerShape.spread);
      positions[offset + 2] = THREE.MathUtils.randFloat(layerShape.farZ, layerShape.nearZ);
      const colorChoice = Math.random();
      const tint = STAR_TINTS.find((entry) => colorChoice < entry.below).color;
      colors[offset] = tint[0];
      colors[offset + 1] = tint[1];
      colors[offset + 2] = tint[2];
      sizes[star] = THREE.MathUtils.randFloat(layerShape.size * 0.45, layerShape.size * 1.25);
      randoms[star] = Math.random();
      // Like a real sky: a few bright stars over a great many faint ones.
      brightnesses[star] = 0.34 + 0.66 * Math.random() ** 2.4;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('random', new THREE.BufferAttribute(randoms, 1));
    geometry.setAttribute('brightness', new THREE.BufferAttribute(brightnesses, 1));

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uFlightDistance: { value: 0 },
        uFlightIntensity: { value: 0 },
        uNearZ: { value: layerShape.nearZ },
        uFarZ: { value: layerShape.farZ },
        uDepthSpan: { value: layerShape.nearZ - layerShape.farZ },
        uLayerSpeed: { value: layerShape.speed },
        uPixelRatio: { value: renderer.getPixelRatio() },
      },
      vertexShader: `
        attribute float size;
        attribute vec3 color;
        attribute float random;
        attribute float brightness;
        uniform float uFlightDistance;
        uniform float uFlightIntensity;
        uniform float uFarZ;
        uniform float uDepthSpan;
        uniform float uLayerSpeed;
        uniform float uPixelRatio;
        varying vec3 vColor;
        varying float vRandom;
        varying float vFlight;
        varying float vAngle;
        varying float vPointSize;
        varying float vNearness;
        varying float vLight;
        varying float vGlow;
        varying float vGlowRadius;

        void main() {
          float moved = position.z - uFarZ + uFlightDistance * uLayerSpeed;
          float wrappedZ = uFarZ + mod(moved, uDepthSpan);
          vec4 mvPosition = modelViewMatrix * vec4(position.xy, wrappedZ, 1.0);
          float perspective = 720.0 / max(180.0, -mvPosition.z);
          float nearness = smoothstep(0.18, 1.0, perspective);
          float rawSize = size * perspective;
          // Only close, bright stars earn a halo and a larger footprint.
          float glow = smoothstep(0.68, 1.0, brightness) * nearness;
          float glowRadius = (1.1 + 2.6 * glow) * uPixelRatio;
          float pointSize = clamp(
            max(
              rawSize * mix(1.0, 2.25, uFlightIntensity * nearness),
              glow * glowRadius * 5.0
            ),
            0.65,
            26.0
          );
          gl_PointSize = pointSize;
          gl_Position = projectionMatrix * mvPosition;
          vColor = color;
          vRandom = random;
          vFlight = uFlightIntensity;
          vAngle = atan(mvPosition.y, mvPosition.x);
          vPointSize = pointSize;
          vNearness = nearness;
          vGlow = glow;
          vGlowRadius = glowRadius;
          float depthProgress = (wrappedZ - uFarZ) / uDepthSpan;
          float depthFade = smoothstep(0.0, 0.035, depthProgress)
            * (1.0 - smoothstep(0.97, 1.0, depthProgress));
          // A star too distant to fill a pixel dims instead of shrinking.
          vLight = brightness * clamp(rawSize / 0.6, 0.42, 1.0) * depthFade;
        }
      `,
      fragmentShader: `
        precision highp float;
        uniform float uTime;
        varying vec3 vColor;
        varying float vRandom;
        varying float vFlight;
        varying float vAngle;
        varying float vPointSize;
        varying float vNearness;
        varying float vLight;
        varying float vGlow;
        varying float vGlowRadius;

        mat2 rotate2d(float angle) {
          float sine = sin(angle);
          float cosine = cos(angle);
          return mat2(cosine, sine, -sine, cosine);
        }

        void main() {
          vec2 centered = gl_PointCoord - 0.5;
          vec2 radial = rotate2d(-vAngle) * centered;
          float pixel = 1.0 / max(vPointSize, 1.0);
          float motion = clamp(vFlight * mix(0.2, 1.0, vNearness), 0.0, 1.0);

          // Keep the luminous head compact while the point footprint grows to hold its trail.
          float headOffset = 0.1 * motion;
          vec2 head = radial - vec2(headOffset, 0.0);
          float headDistance = length(head);
          float headRadius = clamp(
            pixel * mix(0.62, 0.9, vRandom) * (1.0 + vGlow * 0.7),
            0.03,
            0.4
          );
          float headEdge = max(pixel * 0.6, 0.012);
          float core = 1.0 - smoothstep(headRadius, headRadius + headEdge, headDistance);

          // Bright stars bloom softly and throw a faint four-point flare.
          float sigma = max(vGlowRadius * pixel, 0.001);
          float halo = exp(-headDistance * headDistance / (2.0 * sigma * sigma));
          vec2 flare = abs(rotate2d(vAngle) * head);
          float flareReach = sigma * 2.4;
          float spikes = exp(-flare.x / flareReach) * exp(-flare.y / (pixel * 0.55))
            + exp(-flare.y / flareReach) * exp(-flare.x / (pixel * 0.55));
          float bloom = vGlow * (halo * 0.42 + spikes * 0.3 * vGlow);

          // Forward motion is radial, so the thin negative-x wake always points inward.
          float trailWidth = max(pixel * 0.48, 0.012);
          float trailFeather = max(pixel * 0.5, 0.014);
          float trailLine = 1.0 - smoothstep(
            trailWidth,
            trailWidth + trailFeather,
            abs(radial.y)
          );
          float trailFade = smoothstep(-0.48, headOffset - 0.03, radial.x);
          float trailCutoff = 1.0 - smoothstep(
            headOffset - 0.02,
            headOffset + max(pixel, 0.03),
            radial.x
          );
          float streak = trailLine * trailFade * trailCutoff * motion;
          float twinkle = 0.8
            + 0.15 * sin(uTime * (1.3 + vRandom * 2.2) + vRandom * 19.7)
            + 0.05 * sin(uTime * (3.4 + vRandom) + vRandom * 7.1);
          float alpha = max(max(core, bloom) * twinkle, streak * 0.5) * vLight;
          if (alpha < 0.004) discard;
          // The hottest part of a bright star burns toward white.
          vec3 tint = mix(vColor, vec3(1.0), core * vGlow * 0.55);
          gl_FragColor = vec4(tint, clamp(alpha, 0.0, 1.0));
        }
      `,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
    });

    const points = new THREE.Points(geometry, material);
    points.userData.parallax = layerShape.parallax;
    points.userData.baseRotation = (index - 1) * 0.015;
    points.userData.swirl = STAR_LAYER_SWIRL[index];
    return points;
  }

  function createStars(total) {
    clearStars();
    const counts = distributeStarCount(total, baseWeights);
    STAR_LAYER_SHAPES.forEach((shape, index) => {
      const layer = createStarLayer(shape, counts[index], index);
      starLayers.push(layer);
      scene.add(layer);
    });
  }

  function clearStars() {
    while (starLayers.length) {
      const layer = starLayers.pop();
      scene.remove(layer);
      layer.geometry.dispose();
      layer.material.dispose();
    }
  }

  function createNebula() {
    const size = context.quality.name === 'compact' ? 144 : 192;
    for (let index = 0; index < context.quality.nebulaCount; index += 1) {
      const { body, accent } = NEBULA_PALETTE[index % NEBULA_PALETTE.length];
      const texture = createNebulaTexture(body, index, { size, accent });
      const material = new THREE.SpriteMaterial({
        map: texture,
        color: 0xffffff,
        opacity: context.quality.name === 'compact' ? 0.25 : 0.32,
        blending: THREE.NormalBlending,
        depthTest: false,
        depthWrite: false,
        transparent: true,
      });
      material.toneMapped = false;
      const sprite = new THREE.Sprite(material);
      const [anchorX, anchorY] = NEBULA_ANCHORS[index % NEBULA_ANCHORS.length];
      sprite.position.z = -900 - index * 210;
      sprite.userData.anchor = new THREE.Vector2(
        anchorX + THREE.MathUtils.randFloatSpread(0.06),
        anchorY + THREE.MathUtils.randFloatSpread(0.06),
      );
      sprite.userData.size = THREE.MathUtils.randFloat(0.9, 1.1);
      sprite.userData.opacity = material.opacity;
      sprite.material.rotation = index * 0.73;
      sprite.userData.base = sprite.position.clone();
      sprite.userData.phase = Math.random() * Math.PI * 2;
      sprite.userData.parallax = 0.015 + index * 0.004;
      nebulaSprites.push(sprite);
      scene.add(sprite);
    }
    layoutNebula();
  }

  function layoutNebula() {
    // Fit each cloud to the camera's visible area at its own depth. Anchors
    // reach the outer sky on wide displays and stay consistent after resizing.
    const heightPerDepth = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    nebulaSprites.forEach((sprite) => {
      const viewHeight = heightPerDepth * (camera.position.z - sprite.position.z);
      const viewWidth = viewHeight * camera.aspect;
      const { anchor, size, base } = sprite.userData;
      base.set((anchor.x - 0.5) * viewWidth, (0.5 - anchor.y) * viewHeight, sprite.position.z);
      sprite.position.copy(base);
      // Keep cloud proportions while covering both tall and ultrawide screens.
      const scale = Math.max(viewHeight * 0.9, viewWidth * 0.58 / 1.4) * size;
      sprite.userData.scale = scale;
      sprite.scale.set(scale * 1.4, scale, 1);
    });
  }

  function createCelestialOverlay() {
    celestialCanvas = document.createElement('canvas');
    celestialCanvas.className = 'scene-canvas';
    celestialCanvas.style.zIndex = '3';
    celestialCanvas.style.pointerEvents = 'none';
    celestialCanvas.setAttribute('aria-hidden', 'true');
    celestialContext = celestialCanvas.getContext('2d');
    context.container.append(celestialCanvas);
    resizeCelestialOverlay();
  }

  function resizeCelestialOverlay() {
    if (!celestialCanvas || !celestialContext) return;
    const dpr = Math.min(renderer?.getPixelRatio?.() || 1, 1.5);
    celestialCanvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
    celestialCanvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
    celestialCanvas.style.width = `${window.innerWidth}px`;
    celestialCanvas.style.height = `${window.innerHeight}px`;
    celestialContext.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function spawnCelestialEvent() {
    if (!context.motion.celestialEvents || celestialEvents.length >= 3) return;
    const rightward = Math.random() > 0.5;
    const angle = 0.58 + Math.random() * 0.4;
    const speed = 430 + Math.random() * 300;
    const directionX = Math.cos(rightward ? angle : Math.PI - angle);
    const directionY = Math.sin(angle);
    celestialEvents.push({
      x: rightward ? -100 + Math.random() * window.innerWidth * 0.6 : window.innerWidth + 100,
      y: -100 + Math.random() * window.innerHeight * 0.34,
      vx: directionX * speed,
      vy: directionY * speed,
      directionX,
      directionY,
      age: 0,
      life: 0.8 + Math.random() * 0.75,
      length: 80 + Math.random() * 110,
    });
  }

  function updateCelestialEvents(delta) {
    if (!celestialContext) return;
    celestialContext.clearRect(0, 0, window.innerWidth, window.innerHeight);
    if (!context.motion.celestialEvents) return;
    if (elapsed >= nextCelestialAt) {
      spawnCelestialEvent();
      nextCelestialAt = elapsed + 4 + Math.random() * 7;
    }
    celestialContext.save();
    celestialContext.globalCompositeOperation = 'lighter';
    for (let index = celestialEvents.length - 1; index >= 0; index -= 1) {
      const event = celestialEvents[index];
      event.age += delta;
      event.x += event.vx * delta;
      event.y += event.vy * delta;
      const progress = event.age / event.life;
      if (progress >= 1) {
        celestialEvents.splice(index, 1);
        continue;
      }
      const alpha = Math.sin(progress * Math.PI) * 0.4;
      const endX = event.x - event.directionX * event.length;
      const endY = event.y - event.directionY * event.length;
      const gradient = celestialContext.createLinearGradient(event.x, event.y, endX, endY);
      gradient.addColorStop(0, `rgba(226,232,248,${alpha})`);
      gradient.addColorStop(1, 'rgba(100,124,164,0)');
      celestialContext.strokeStyle = gradient;
      celestialContext.lineWidth = 1.4;
      celestialContext.beginPath();
      celestialContext.moveTo(event.x, event.y);
      celestialContext.lineTo(endX, endY);
      celestialContext.stroke();
    }
    if (blackHole.active && celestialEvents.length) hideCelestialEventsBehindLens();
    celestialContext.restore();
  }

  // Shooting stars are drawn above the WebGL sky, so the lens cannot bend
  // them. Fade them out where they would cross the lensed region.
  function hideCelestialEventsBehindLens() {
    const lensRadius = measureBlackHoleLens(blackHole);
    const centerX = window.innerWidth / 2;
    const centerY = window.innerHeight / 2;
    const mask = celestialContext.createRadialGradient(
      centerX, centerY, 0, centerX, centerY, lensRadius,
    );
    mask.addColorStop(0, 'rgba(0,0,0,1)');
    mask.addColorStop(0.6, 'rgba(0,0,0,1)');
    mask.addColorStop(1, 'rgba(0,0,0,0)');
    celestialContext.globalCompositeOperation = 'destination-out';
    celestialContext.fillStyle = mask;
    celestialContext.fillRect(
      centerX - lensRadius, centerY - lensRadius, lensRadius * 2, lensRadius * 2,
    );
  }

  function resizeBlackHole() {
    if (blackHole.active) fitBlackHoleToLogo(blackHole, context.logo);
    resizeBlackHolePass(blackHole, renderer);
  }

  function activateBlackHole() {
    if (blackHole.active || disposed) return;
    try {
      blackHole.active = true;
      blackHole.progress = context.motion.reducedMotion ? 1 : 0;
      document.documentElement.dataset.blackHole = 'active';
      updateBlackHolePass(blackHole, elapsed, blackHole.progress);
      resizeBlackHole();
    } catch (error) {
      reportFatal('init-failed', error);
    }
  }

  function onLogoClick() {
    const now = performance.now();
    blackHole.clickTimes = blackHole.clickTimes.filter((time) => now - time <= 3000);
    blackHole.clickTimes.push(now);
    if (blackHole.clickTimes.length >= 3) activateBlackHole();
  }

  function updateBlackHole(delta) {
    if (!blackHole.active) return;
    const duration = Number.isFinite(hooks.blackHoleGrowthDuration)
      ? Math.max(0, hooks.blackHoleGrowthDuration)
      : context.motion.blackHoleGrowthDuration;
    if (Number.isFinite(hooks.blackHoleProgressOverride)) {
      blackHole.progress = THREE.MathUtils.clamp(hooks.blackHoleProgressOverride, 0, 1);
    } else {
      blackHole.progress = duration === 0
        ? 1
        : Math.min(1, blackHole.progress + (delta * 1000) / duration);
    }
    updateBlackHolePass(blackHole, elapsed, blackHole.progress);
  }

  function updateScene(delta, now) {
    elapsed += delta;
    updateBlackHole(delta);
    // Tilt or the mouse steers the sky, behind the black hole as well.
    const tilt = context.deviceTilt.getInput();
    pointerTarget.set(
      tilt.active ? tilt.x : mouseTarget.x,
      tilt.active ? tilt.y : mouseTarget.y,
    );
    pointerActiveUntil = tilt.active ? now + POINTER_ACTIVITY_HOLD_MS : mouseActiveUntil;
    pointerCurrent.x = damp(pointerCurrent.x, pointerTarget.x, 5.5, delta);
    pointerCurrent.y = damp(pointerCurrent.y, pointerTarget.y, 5.5, delta);
    holePresence = damp(holePresence, blackHole.active ? 1 : 0, 1.2, delta);

    const interactionTarget = context.motion.pointerParallax && now < pointerActiveUntil
      ? 1
      : 0;
    interactionBlend = damp(
      interactionBlend,
      interactionTarget,
      interactionTarget > interactionBlend ? 3.2 : 0.9,
      delta,
    );
    const targetFlight = context.motion.automaticFlight
      ? THREE.MathUtils.lerp(IDLE_FLIGHT_INTENSITY, POINTER_FLIGHT_INTENSITY, interactionBlend)
        * THREE.MathUtils.lerp(1, BLACK_HOLE_FLIGHT_SCALE, holePresence)
      : 0;
    flightIntensity = damp(flightIntensity, targetFlight, 1.8, delta);
    flightDistance += delta * context.quality.flightSpeed * flightIntensity;
    if (context.motion.automaticFlight) {
      swirlAngle += delta * BLACK_HOLE_SWIRL_RATE * holePresence;
    }

    const idleBlend = context.motion.automaticFlight ? 1 - interactionBlend : 0;
    const idleX = Math.sin(elapsed * 0.17) * 18 * idleBlend;
    const idleY = Math.sin(elapsed * 0.13) * 12 * idleBlend;
    const pointerX = pointerCurrent.x * interactionBlend + idleX;
    const pointerY = pointerCurrent.y * interactionBlend + idleY;
    camera.position.x = damp(camera.position.x, -pointerX * 0.035, 3.2, delta);
    camera.position.y = damp(camera.position.y, pointerY * 0.028, 3.2, delta);
    camera.rotation.x = damp(camera.rotation.x, -pointerY * 0.000035, 3.5, delta);
    camera.rotation.y = damp(camera.rotation.y, -pointerX * 0.00004, 3.5, delta);

    starLayers.forEach((layer) => {
      layer.material.uniforms.uTime.value = elapsed;
      layer.material.uniforms.uFlightDistance.value = flightDistance;
      layer.material.uniforms.uFlightIntensity.value = flightIntensity;
      layer.material.uniforms.uPixelRatio.value = renderer.getPixelRatio();
      layer.position.x = -pointerX * layer.userData.parallax;
      layer.position.y = pointerY * layer.userData.parallax;
      layer.rotation.z = layer.userData.baseRotation + swirlAngle * layer.userData.swirl;
    });
    nebulaSprites.forEach((sprite) => {
      const phase = sprite.userData.phase;
      const driftTime = context.motion.reducedMotion ? 0 : elapsed;
      const breath = Math.sin(driftTime * 0.12 + phase);
      sprite.position.x = sprite.userData.base.x - pointerX * sprite.userData.parallax
        + Math.sin(driftTime * 0.045 + phase) * 28;
      sprite.position.y = sprite.userData.base.y + pointerY * sprite.userData.parallax
        + Math.cos(driftTime * 0.035 + phase) * 22;
      sprite.scale.set(
        sprite.userData.scale * (1.4 + breath * 0.045),
        sprite.userData.scale * (1 - breath * 0.025),
        1,
      );
      sprite.material.opacity = sprite.userData.opacity * (0.88 + breath * 0.12);
    });
    // The black hole forms around the logo, so the logo settles at the
    // center while the sky behind it keeps its parallax.
    logoFollow = damp(logoFollow, blackHole.active ? 0 : 1, 5, delta);
    if (context.coarsePointer) {
      context.logo.style.transform = 'translate(-50%, -50%)';
    } else {
      const logoRatio = (context.quality.name === 'compact' ? 0.026 : 0.048)
        * logoFollow
        * (blackHole.active ? 1 - blackHole.entry.core : 1);
      const logoX = -pointerX * logoRatio;
      const logoY = -pointerY * logoRatio;
      context.logo.style.transform = `translate(calc(-50% + ${logoX.toFixed(2)}px), calc(-50% + ${logoY.toFixed(2)}px))`;
    }
    updateCelestialEvents(delta);
  }

  function render() {
    if (blackHole.active) {
      renderBlackHolePass(blackHole, renderer, scene, camera);
    } else {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
    }
  }

  function renderFirstFrame() {
    return new Promise((resolve, reject) => {
      requestAnimationFrame((now) => {
        try {
          updateScene(0, now);
          render();
          if (hooks.webglFirstFrameFailure) throw new Error('Forced first-frame failure');
          assertSuccessfulFrame('first');
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  function assertSuccessfulFrame(stage) {
    const errorCode = gl.getError();
    if (errorCode !== gl.NO_ERROR) {
      throw new Error(`WebGL error after ${stage} frame: ${errorCode}`);
    }
  }

  function clearPendingWebGLErrors() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (gl.getError() === gl.NO_ERROR) return;
    }
  }

  function animate(now) {
    if (disposed || fatalReported || recovering || document.hidden) {
      rafId = 0;
      return;
    }
    const delta = Math.min(clock.getDelta(), 0.05);
    try {
      updateScene(delta, now);
      render();
      monitorFrameRate(now);
      rafId = requestAnimationFrame(animate);
    } catch (error) {
      reportFatal('init-failed', error);
    }
  }

  function monitorFrameRate(now) {
    if (recovering) return;
    framesForQuality += 1;
    const windowDuration = now - qualityWindowStarted;
    if (windowDuration < 3000) return;
    const fps = framesForQuality / (windowDuration / 1000);
    if (fps < 30 && renderer.getPixelRatio() > 1) {
      qualityReduced = true;
      renderer.setPixelRatio(Math.max(1, renderer.getPixelRatio() * 0.75));
      onResize();
    }
    resetQualityWindow(now);
  }

  function resetQualityWindow(now = performance.now()) {
    framesForQuality = 0;
    qualityWindowStarted = now;
  }

  function onResize() {
    if (disposed || fatalReported || recovering) return;
    try {
      camera.aspect = window.innerWidth / Math.max(window.innerHeight, 1);
      camera.updateProjectionMatrix();
      layoutNebula();
      renderer.setSize(window.innerWidth, window.innerHeight, false);
      resizeCelestialOverlay();
      resizeBlackHole();
    } catch (error) {
      reportFatal('init-failed', error);
    }
  }

  function onPointerMove(event) {
    if (
      !context.motion.pointerParallax
      || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')
    ) return;
    mouseTarget.set(event.clientX - window.innerWidth / 2, event.clientY - window.innerHeight / 2);
    mouseActiveUntil = performance.now() + POINTER_ACTIVITY_HOLD_MS;
  }

  function resetPointer() {
    mouseTarget.set(0, 0);
    mouseActiveUntil = 0;
  }

  function onVisibilityChange() {
    if (document.hidden) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    } else if (!disposed && !recovering && !rafId) {
      resetQualityWindow();
      clock.getDelta();
      rafId = requestAnimationFrame(animate);
    }
  }

  function onContextLost(event) {
    event.preventDefault();
    if (disposed || fatalReported) return;
    const now = performance.now();
    const repeated = lastContextLossAt !== null && now - lastContextLossAt <= 30_000;
    lastContextLossAt = now;
    cancelAnimationFrame(rafId);
    rafId = 0;
    cancelAnimationFrame(restoreRafId);
    restoreRafId = 0;
    resetQualityWindow(now);
    if (repeated) {
      reportFatal('context-lost', new Error('WebGL context was lost twice within 30 seconds'));
      return;
    }
    recovering = true;
    context.onRecovering?.(now);
    restoreTimeout = window.setTimeout(() => {
      if (recovering) reportFatal('context-lost', new Error('WebGL context restoration timed out'));
    }, Number.isFinite(hooks.contextRestoreTimeout) ? hooks.contextRestoreTimeout : 5000);
  }

  function onContextRestored() {
    if (!recovering || disposed || fatalReported) return;
    cancelAnimationFrame(restoreRafId);
    restoreRafId = requestAnimationFrame(() => {
      restoreRafId = 0;
      if (!recovering || disposed || fatalReported) return;
      try {
        renderer.resetState();
        clearPendingWebGLErrors();
        renderer.setSize(window.innerWidth, window.innerHeight, false);
        resizeBlackHole();
        render();
        if (hooks.webglRestoreFrameFailure) throw new Error('Forced restored-frame failure');
        assertSuccessfulFrame('restored');
        window.clearTimeout(restoreTimeout);
        restoreTimeout = 0;
        recovering = false;
        context.onRecovered?.();
        resetQualityWindow();
        clock.getDelta();
        if (!document.hidden) rafId = requestAnimationFrame(animate);
      } catch (error) {
        reportFatal('context-lost', error);
      }
    });
  }

  function reportFatal(reason, error) {
    if (fatalReported || disposed) return;
    fatalReported = true;
    recovering = false;
    cancelAnimationFrame(rafId);
    rafId = 0;
    cancelAnimationFrame(restoreRafId);
    restoreRafId = 0;
    window.clearTimeout(restoreTimeout);
    context.onFatal?.(reason, error);
  }

  function setStarCount(nextCount) {
    const next = clampStarCount(nextCount);
    if (next === currentStarCount || disposed) return currentStarCount;
    const previous = currentStarCount;
    try {
      currentStarCount = next;
      createStars(currentStarCount);
      renderer.compile(scene, camera);
      render();
    } catch (error) {
      currentStarCount = previous;
      try { createStars(previous); } catch { /* The fatal fallback will dispose the scene. */ }
      reportFatal('init-failed', error);
    }
    return currentStarCount;
  }

  function simulateContextLoss({ restoreAfter } = {}) {
    const lostEvent = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(lostEvent);
    window.clearTimeout(simulatedRestoreTimeout);
    if (Number.isFinite(restoreAfter)) {
      simulatedRestoreTimeout = window.setTimeout(() => {
        canvas.dispatchEvent(new Event('webglcontextrestored'));
      }, Math.max(0, restoreAfter));
    }
  }

  function cleanup() {
    disposed = true;
    cancelAnimationFrame(rafId);
    cancelAnimationFrame(restoreRafId);
    window.clearTimeout(restoreTimeout);
    window.clearTimeout(simulatedRestoreTimeout);
    abortController.abort();
    clearStars();
    while (nebulaSprites.length) {
      const sprite = nebulaSprites.pop();
      scene.remove(sprite);
      sprite.material.map?.dispose();
      sprite.material.dispose();
    }
    disposeBlackHolePass(blackHole);
    renderer?.dispose();
    celestialCanvas?.remove();
    canvas.remove();
    delete document.documentElement.dataset.blackHole;
    context.logo.style.transform = 'translate(-50%, -50%)';
  }

  return {
    dispose: cleanup,
    getStarCount: () => currentStarCount,
    setStarCount,
    activateBlackHole,
    simulateContextLoss,
    getDiagnostics() {
      const drawingBufferSize = renderer.getDrawingBufferSize(new THREE.Vector2());
      const blackHoleCenter = blackHole.material.uniforms.uCenter.value;
      return {
        quality: context.quality.name,
        reducedMotion: context.motion.reducedMotion,
        pixelRatio: renderer.getPixelRatio(),
        qualityReduced,
        recovering,
        flightIntensity,
        flightDistance,
        swirlAngle,
        interactionBlend,
        parallaxTarget: { x: pointerTarget.x, y: pointerTarget.y },
        blackHoleActive: blackHole.active,
        blackHoleProgress: blackHole.progress,
        blackHoleEntry: { ...blackHole.entry },
        blackHoleFlowTime: blackHole.flowTime,
        blackHoleCenter: { x: blackHoleCenter.x, y: blackHoleCenter.y },
        blackHoleTargetRadius: blackHole.targetRadius,
        blackHoleCoreRadius: blackHole.coreRadius,
        blackHoleStartCoreRadius: blackHole.startCoreRadius,
        blackHoleLogoDiameterCss: blackHole.logoDiameterCss,
        blackHoleStartCoreDiameterCss: blackHole.startCoreDiameterCss,
        blackHoleCoreDiameterCss: blackHole.coreDiameterCss,
        blackHoleCurrentCoreDiameterCss: THREE.MathUtils.lerp(
          blackHole.startCoreDiameterCss,
          blackHole.coreDiameterCss,
          blackHole.entry.radius,
        ),
        blackHoleTargetDiameterCss: blackHole.targetDiameterCss,
        blackHoleLensDiameterCss: blackHole.lensDiameterCss,
        blackHoleSceneTargetSize: {
          width: blackHole.sceneTarget.width,
          height: blackHole.sceneTarget.height,
        },
        drawingBufferSize: { width: drawingBufferSize.x, height: drawingBufferSize.y },
        // Centers and sizes as fractions of the viewport, for layout checks.
        nebulaClouds: nebulaSprites.map((sprite) => {
          const center = sprite.position.clone().project(camera);
          const viewHeight = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
            * (camera.position.z - sprite.position.z);
          return {
            x: (center.x + 1) / 2,
            y: (1 - center.y) / 2,
            width: sprite.scale.x / (viewHeight * camera.aspect),
            height: sprite.scale.y / viewHeight,
          };
        }),
        nebulaMaxOpacity: Math.max(0, ...nebulaSprites.map((sprite) => sprite.material.opacity)),
        nebulaUsesNormalBlending: nebulaSprites.every(
          (sprite) => sprite.material.blending === THREE.NormalBlending,
        ),
        starCount: currentStarCount,
        celestialEventCount: celestialEvents.length,
      };
    },
  };
}
