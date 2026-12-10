import * as THREE from 'three';

const BASE_TARGET_RADIUS = 0.32;
const CORE_TO_TARGET_LIMIT = 0.82;
const LENS_RADIUS_MULTIPLIER = 2.3;
const DISK_OUTER_LIMITS = Object.freeze([2, 2.6]);

function smootherStep(value) {
  const clamped = Math.min(1, Math.max(0, value));
  return clamped * clamped * clamped * (
    clamped * (clamped * 6 - 15) + 10
  );
}

function stagedReveal(progress, start, end) {
  return smootherStep((progress - start) / Math.max(end - start, Number.EPSILON));
}

export function calculateBlackHoleEntry(progress, reducedMotion = false) {
  if (reducedMotion) {
    return { core: 1, radius: 1, lens: 1, rim: 1, disk: 1, dim: 1, gather: 1 };
  }

  const clamped = Math.min(1, Math.max(0, Number(progress) || 0));
  return {
    core: stagedReveal(clamped, 0, 0.24),
    radius: stagedReveal(clamped, 0, 0.42),
    lens: stagedReveal(clamped, 0.02, 0.8),
    rim: stagedReveal(clamped, 0.04, 0.42),
    disk: stagedReveal(clamped, 0.1, 0.62),
    dim: stagedReveal(clamped, 0.06, 0.72),
    gather: stagedReveal(clamped, 0.18, 0.95),
  };
}

export function calculateBlackHoleLayout({
  viewportWidth,
  viewportHeight,
  logoWidth,
  logoHeight,
}) {
  const minDimension = Math.max(1, Math.min(viewportWidth, viewportHeight));
  const logoDiameter = Math.max(0, logoWidth, logoHeight);
  const padding = Math.min(48, minDimension * 0.1);
  const desiredCoreDiameter = Math.max(logoDiameter + padding, minDimension * 0.34);
  const startCoreDiameter = Math.min(
    desiredCoreDiameter,
    logoDiameter + Math.min(14, padding * 0.35),
  );
  const fittedTargetRadius = desiredCoreDiameter
    / (2 * minDimension * CORE_TO_TARGET_LIMIT);
  const targetRadius = Math.max(BASE_TARGET_RADIUS, fittedTargetRadius);
  const coreRadius = Math.min(
    desiredCoreDiameter / (2 * minDimension),
    targetRadius * CORE_TO_TARGET_LIMIT,
  );

  return {
    targetRadius,
    coreRadius,
    startCoreRadius: startCoreDiameter / (2 * minDimension),
    logoDiameterCss: logoDiameter,
    startCoreDiameterCss: startCoreDiameter,
    coreDiameterCss: coreRadius * minDimension * 2,
    targetDiameterCss: targetRadius * minDimension * 2,
    lensDiameterCss: targetRadius * LENS_RADIUS_MULTIPLIER * minDimension * 2,
  };
}

function fullScreenVertexShader() {
  return `
    varying vec2 vUv;

    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;
}

// One full-screen pass draws the whole sky while the black hole is active.
// Outside the lens it copies the scene texel for texel; inside it bends the
// sky around the shadow and adds the photon ring and the accretion disk.
function createCompositeMaterial(sceneTexture, reducedMotion) {
  const revealed = reducedMotion ? 1 : 0;
  const material = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: sceneTexture },
      uTime: { value: 0 },
      uProgress: { value: 0 },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uCenter: { value: new THREE.Vector2(0.5, 0.5) },
      uTargetRadius: { value: BASE_TARGET_RADIUS },
      uCoreRadius: { value: 0.24 },
      uStartCoreRadius: { value: 0.2 },
      uDiskOuter: { value: DISK_OUTER_LIMITS[1] },
      uReducedMotion: { value: reducedMotion ? 1 : 0 },
      uCoreReveal: { value: revealed },
      uRadiusReveal: { value: revealed },
      uLensReveal: { value: revealed },
      uRimReveal: { value: revealed },
      uDiskReveal: { value: revealed },
      uDimReveal: { value: revealed },
      uGatherReveal: { value: revealed },
    },
    defines: {
      LENS_RADIUS_MULTIPLIER: LENS_RADIUS_MULTIPLIER.toFixed(4),
    },
    vertexShader: fullScreenVertexShader(),
    fragmentShader: `
      precision highp float;
      uniform sampler2D tScene;
      uniform float uTime;
      uniform float uProgress;
      uniform vec2 uResolution;
      uniform vec2 uCenter;
      uniform float uTargetRadius;
      uniform float uCoreRadius;
      uniform float uStartCoreRadius;
      uniform float uDiskOuter;
      uniform float uReducedMotion;
      uniform float uCoreReveal;
      uniform float uRadiusReveal;
      uniform float uLensReveal;
      uniform float uRimReveal;
      uniform float uDiskReveal;
      uniform float uDimReveal;
      uniform float uGatherReveal;
      varying vec2 vUv;

      const float TAU = 6.28318530718;
      // Radii below are measured in shadow radii.
      const float EINSTEIN_RADIUS = 1.34;
      const float DISK_INNER = 1.22;
      // The disk is seen 5 degrees above its plane: a thin blade of light.
      const float DISK_SIN = 0.0872;
      const float DISK_COS = 0.9962;
      const float DISK_TAN = 0.0875;
      const float DISK_BEND = 1.28;
      // Depth behind the hole over which a ray's bending sets in.
      const float DISK_BEND_ONSET = 0.45;
      const float DISK_ROLL = -0.1;
      const float DISK_SPIN = 0.06;
      const float FLOW_PERIOD = 18.0;

      float hash21(vec2 point) {
        vec3 mixed = fract(vec3(point.xyx) * 0.1031);
        mixed += dot(mixed, mixed.yzx + 33.33);
        return fract((mixed.x + mixed.y) * mixed.z);
      }

      mat2 rotate2d(float angle) {
        float sine = sin(angle);
        float cosine = cos(angle);
        return mat2(cosine, sine, -sine, cosine);
      }

      float smoother(float value) {
        value = clamp(value, 0.0, 1.0);
        return value * value * value * (value * (value * 6.0 - 15.0) + 10.0);
      }

      // Value noise that wraps once around the disk, so streaks have no seam.
      float orbitNoise(float turns, float lane, float cells, float seed) {
        float around = fract(turns) * cells;
        float cell = floor(around);
        float local = around - cell;
        local = local * local * (3.0 - 2.0 * local);
        float laneCell = floor(lane);
        float laneLocal = lane - laneCell;
        laneLocal = laneLocal * laneLocal * (3.0 - 2.0 * laneLocal);
        float next = mod(cell + 1.0, cells);
        float a = hash21(vec2(cell, laneCell) + seed);
        float b = hash21(vec2(next, laneCell) + seed);
        float c = hash21(vec2(cell, laneCell + 1.0) + seed);
        float d = hash21(vec2(next, laneCell + 1.0) + seed);
        return mix(mix(a, b, local), mix(c, d, local), laneLocal);
      }

      // Near half of the disk, seen directly along a straight ray. "q" is the
      // screen point in shadow radii, in the disk's rolled frame.
      vec2 nearDiskHit(vec2 q) {
        return vec2(q.x, q.y / DISK_SIN);
      }

      // Far half. Behind the hole the ray bends toward it, lifting the far
      // side into an arc over the shadow and a mirrored arc below it. A ray
      // that has travelled "depth" past the hole is pulled in by
      // kappa * depth^2 / (depth + onset): no bending right at the hole, so
      // the far half joins the near half without a crease. Meeting the tilted
      // disk is then a quadratic in depth; the root that carries on from the
      // near half holds until the bending flips the image over. Where depth
      // comes out negative there is no far image.
      vec2 farDiskHit(vec2 q, out float depth) {
        float impact = max(length(q), 0.2);
        float kappa = DISK_BEND / (impact * impact * impact * impact);
        float slope = DISK_TAN + kappa * q.y;
        float reach = DISK_TAN * DISK_BEND_ONSET - q.y;
        float root = sqrt(max(
          reach * reach + 4.0 * slope * q.y * DISK_BEND_ONSET,
          0.0
        ));
        float divisor = slope < 0.0 ? reach - root : reach + root;
        depth = 2.0 * q.y * DISK_BEND_ONSET
          / (abs(divisor) > 0.00001 ? divisor : 0.00001);
        float travelled = max(depth, 0.0);
        float pull = kappa * travelled * travelled / (travelled + DISK_BEND_ONSET);
        return vec2(q.x * (1.0 - pull), depth / DISK_COS);
      }

      // What one pixel spans on the disk, x in radius and y in turns of orbit,
      // measured from the hits one pixel across and one pixel up. This is
      // worked out by hand rather than with fwidth(): GPU derivatives are
      // shared by 2x2 pixel blocks and go wrong beside a branch, which drew a
      // dashed line along the seam between the two halves of the disk.
      vec2 diskFootprint(vec2 hit, vec2 hitAcross, vec2 hitUp) {
        float rho = length(hit);
        float rhoAcross = length(hitAcross);
        float rhoUp = length(hitUp);
        vec2 direction = hit / max(rho, 0.001);
        return vec2(
          abs(rhoAcross - rho) + abs(rhoUp - rho),
          (
            length(hitAcross / max(rhoAcross, 0.001) - direction)
            + length(hitUp / max(rhoUp, 0.001) - direction)
          ) / TAU
        );
      }

      // Long azimuthal streaks: few cells around the orbit, many across it.
      // Where the image of the disk is squeezed, detail fades to its mean:
      // lanes thinner than a couple of pixels would shimmer, and streaks
      // shorter than a few pixels would read as a dotted line.
      float diskStreaks(float turns, float rho, vec2 footprint, float seed) {
        vec3 lanes = vec3(6.0, 15.0, 37.0);
        vec3 cells = vec3(5.0, 11.0, 23.0);
        vec3 detail = (1.0 - smoothstep(0.25, 0.7, lanes * footprint.x))
          * (1.0 - smoothstep(0.04, 0.16, cells * footprint.y));
        return 0.5
          + (orbitNoise(turns, rho * lanes.x, cells.x, seed) - 0.5) * 0.5 * detail.x
          + (orbitNoise(turns, rho * lanes.y, cells.y, seed + 19.0) - 0.5) * 0.3 * detail.y
          + (orbitNoise(turns, rho * lanes.z, cells.z, seed + 47.0) - 0.5) * 0.2 * detail.z;
      }

      // Light leaving one point of the disk plane. hit.x runs along the
      // blade, hit.y away from the viewer; both are in shadow radii.
      vec3 diskLight(vec2 hit, vec2 footprint, float outer, float flowTime) {
        float rho = max(length(hit), 0.001);
        float width = max(outer - DISK_INNER, 0.001);
        float span = (rho - DISK_INNER) / width;
        // A pixel that spans much of the disk's width sees soft edges and
        // only a share of the light, so thin slivers fade out smoothly.
        float blur = footprint.x / width;
        float envelope = smoothstep(-0.5 * blur, 0.07 + 0.5 * blur, span)
          * (1.0 - smoothstep(0.4 - 0.5 * blur, 1.0 + 0.5 * blur, span))
          / (1.0 + 0.6 * blur);
        if (envelope < 0.002) return vec3(0.0);

        // Inner orbits run faster. Two crossfading layers restart in turn so
        // the shear between neighboring orbits never winds up without bound.
        float turns = atan(hit.y, hit.x) / TAU;
        float orbitRate = DISK_SPIN * pow(DISK_INNER / rho, 1.5);
        // That shear also widens the stretch of orbit one pixel covers.
        float shear = 1.5 * orbitRate / rho * FLOW_PERIOD * footprint.x;
        float cycle = flowTime / FLOW_PERIOD;
        float streaks = 0.0;
        float weightEnergy = 0.0;
        for (int layer = 0; layer < 2; layer++) {
          float shifted = cycle + 0.5 * float(layer);
          float phase = fract(shifted);
          float weight = 1.0 - abs(2.0 * phase - 1.0);
          float seed = mod(floor(shifted), 61.0) * 7.0 + float(layer) * 3.0;
          float wound = phase - 0.5;
          streaks += weight * diskStreaks(
            turns - orbitRate * wound * FLOW_PERIOD,
            rho,
            vec2(footprint.x, footprint.y + abs(wound) * shear),
            seed
          );
          weightEnergy += weight * weight;
        }
        streaks = 0.5 + (streaks - 0.5) / sqrt(max(weightEnergy, 0.25));
        streaks = smoothstep(0.2, 0.84, streaks);

        // Hotter toward the inner edge; the approaching side is beamed
        // brighter and whiter, the receding side dimmer and redder.
        float heat = pow(DISK_INNER / rho, 1.45);
        float approach = -hit.x / max(rho, 0.001);
        float beam = pow(1.0 + 0.25 * approach, 3.0);
        float energy = heat * beam * (0.26 + 1.2 * streaks) * envelope;
        vec3 tint = mix(
          vec3(0.86, 0.2, 0.05),
          vec3(1.0, 0.55, 0.2),
          smoothstep(0.04, 0.5, energy)
        );
        tint = mix(tint, vec3(1.0, 0.9, 0.74), smoothstep(0.5, 1.9, energy));
        return tint * energy;
      }

      float sceneEdgeMask(vec2 uv) {
        vec2 fade = max(vec2(2.0) / uResolution, vec2(0.0015));
        vec2 lower = smoothstep(vec2(0.0), fade, uv);
        vec2 upper = 1.0 - smoothstep(vec2(1.0) - fade, vec2(1.0), uv);
        return lower.x * lower.y * upper.x * upper.y;
      }

      vec4 sampleScene(vec2 uv) {
        return texture2D(tScene, clamp(uv, vec2(0.001), vec2(0.999)))
          * sceneEdgeMask(uv);
      }

      // Where the sky seen at "radius" from the hole really lies. A point-mass
      // lens shifts it inward by E^2 / r; the shift fades toward the rim of
      // the lens, so the sky beyond it is left untouched.
      float lensSource(float radius, float einstein, float core, float lensRadius) {
        float falloff = 1.0 - smoothstep(lensRadius * 0.5, lensRadius, radius);
        return radius - einstein * einstein / max(radius, core * 0.25) * falloff;
      }

      void main() {
        float minDimension = max(1.0, min(uResolution.x, uResolution.y));
        float pixel = 1.0 / minDimension;
        vec2 centerUv = uCenter / uResolution;
        vec2 toUv = minDimension / uResolution;
        vec2 point = (vUv - centerUv) / toUv;
        float radius = length(point);
        float dim = uDimReveal * 0.16;
        float progress = smoother(uProgress);
        float core = max(
          mix(uStartCoreRadius, uCoreRadius, uRadiusReveal),
          pixel * 8.0
        );
        float lensRadius = mix(core * 1.1, uTargetRadius, progress)
          * LENS_RADIUS_MULTIPLIER;

        // The untouched sky: an exact copy, only dimmed a little.
        if (radius >= lensRadius) {
          vec4 sky = texture2D(tScene, vUv);
          gl_FragColor = mix(sky, vec4(0.0, 0.0, 0.0, 1.0), dim);
          return;
        }

        vec2 radial = radius > 0.0001 ? point / radius : vec2(1.0, 0.0);
        float motionScale = 1.0 - uReducedMotion;
        float flowTime = uTime * motionScale;
        float falloff = 1.0 - smoothstep(lensRadius * 0.5, lensRadius, radius);

        // Inside the Einstein radius the lensed sky is the mirrored secondary
        // image. The lens squeezes the sky radially, so one pixel spans
        // several texels there; a single tap would skip texels and break the
        // stretched stars into dashes. Three taps cover the extra span, and
        // fall together where the sky is not squeezed.
        float einstein = core * EINSTEIN_RADIUS * sqrt(uLensReveal);
        float source = lensSource(radius, einstein, core, lensRadius);
        float squeeze = (
          lensSource(radius + pixel, einstein, core, lensRadius)
          - lensSource(radius - pixel, einstein, core, lensRadius)
        ) / (2.0 * pixel);
        float spread = clamp(squeeze - 1.0, 0.0, 3.0) * pixel * 0.5;
        vec4 sky = (
          sampleScene(centerUv + radial * toUv * (source - spread))
          + sampleScene(centerUv + radial * toUv * source)
          + sampleScene(centerUv + radial * toUv * (source + spread))
        ) / 3.0;
        // Near the Einstein radius every star is smeared into a long arc. Its
        // light is shared out along that arc, so arcs fade as they lengthen
        // instead of ringing the hole with bright scratches.
        float stretch = radius / max(abs(source), pixel);
        sky *= pow(max(stretch, 1.0), -0.75);
        // Inside the Einstein radius the sky is mirrored and squeezed; those
        // secondary images are faint in nature and would only sparkle here.
        // Early in the reveal the Einstein radius is still inside the shadow;
        // the upper edge is held above the lower one because smoothstep is
        // undefined otherwise, and in practice dimmed the whole lens until
        // the two crossed, then snapped back.
        sky *= mix(
          1.0,
          0.12 + 0.88 * smoothstep(
            core,
            max(einstein * 1.04, core * 1.001),
            radius
          ),
          uLensReveal
        );

        vec4 result = mix(sky, vec4(0.0, 0.0, 0.0, 1.0), dim);
        // Darken the backdrop around the hole without dimming the lensed stars.
        float veil = (1.0 - smoothstep(core * 0.9, lensRadius * 0.86, radius))
          * 0.46 * uLensReveal;
        result.a += (1.0 - result.a) * veil;

        float edge = max(pixel * 1.4, core * 0.005);
        float shadow = (1.0 - smoothstep(core - edge, core + edge, radius))
          * uCoreReveal;
        result = mix(result, vec4(0.0, 0.0, 0.0, 1.0), shadow);

        // Accretion disk, in a frame rolled slightly off the horizon.
        vec2 q = rotate2d(DISK_ROLL) * point / core;
        float impact = max(length(q), 0.2);
        float outer = mix(
          DISK_INNER + 0.3,
          uDiskOuter,
          0.25 + 0.75 * uGatherReveal
        );
        // Each half of the disk is traced through this pixel and through its
        // neighbors one pixel across and one pixel up.
        vec2 across = vec2(pixel / core, 0.0);
        vec2 up = vec2(0.0, pixel / core);
        float depth;
        float neighborDepth;
        vec2 nearHit = nearDiskHit(q);
        vec2 nearFootprint = diskFootprint(
          nearHit,
          nearDiskHit(q + across),
          nearDiskHit(q + up)
        );
        vec2 farHit = farDiskHit(q, depth);
        vec2 farFootprint = diskFootprint(
          farHit,
          farDiskHit(q + across, neighborDepth),
          farDiskHit(q + up, neighborDepth)
        );
        vec3 disk = vec3(0.0);
        if (uDiskReveal > 0.0 && impact < outer + 0.2) {
          // The near half would cross the shadow; fade it there so the logo
          // keeps a clean, dark stage.
          if (q.y < 0.0) {
            disk += diskLight(nearHit, nearFootprint, outer, flowTime)
              * smoothstep(0.76, 1.0, impact);
          }
          float escaped = smoothstep(1.0, 1.03, impact);
          if (escaped > 0.0 && depth >= 0.0) {
            disk += diskLight(farHit, farFootprint, outer, flowTime)
              * escaped * (q.y < 0.0 ? 0.82 : 1.0);
          }
        }
        disk *= uDiskReveal;

        // Photon ring: a razor-thin line on the shadow's edge plus its bloom.
        float around = atan(q.y, dot(q, q) > 0.0 ? q.x : 1.0) / TAU;
        float approach = -q.x / impact;
        float ringBeam = 0.78 + 0.3 * approach;
        float shimmer = 0.86 + 0.28 * motionScale * (
          orbitNoise(around - flowTime * 0.021, 0.5, 7.0, 3.0) - 0.5
        ) + 0.16 * motionScale * (
          orbitNoise(around + flowTime * 0.034, 0.5, 17.0, 9.0) - 0.5
        );
        float ringWidth = max(pixel * 1.15, core * 0.0065);
        float ringOffset = (radius - core - edge) / ringWidth;
        float ringLine = exp(-ringOffset * ringOffset);
        float bloomOut = exp(-max(radius - core, 0.0) / (core * 0.075));
        float bloomWide = exp(-max(radius - core, 0.0) / (core * 0.34));
        float bloomIn = exp(-max(core - radius, 0.0) / (core * 0.028));
        float outsideShadow = smoothstep(core - edge, core + edge, radius);
        vec3 ring = vec3(1.0, 0.9, 0.7) * ringLine * 1.5
          + vec3(1.0, 0.62, 0.26) * bloomOut * outsideShadow * 0.42
          + vec3(1.0, 0.5, 0.2) * bloomIn * (1.0 - outsideShadow) * 0.2;
        ring *= ringBeam * shimmer * uRimReveal;

        // Soft glow that stands in for bloom around the blade and the hole.
        float bladeGlow = exp(-(q.y * q.y) / 0.04)
          * smoothstep(0.9, 1.25, abs(q.x))
          * (1.0 - smoothstep(outer * 0.42, outer * 1.02, abs(q.x)));
        vec3 haze = vec3(1.0, 0.5, 0.18) * bladeGlow * 0.16
          * (0.75 + 0.45 * approach) * uDiskReveal
          + vec3(0.95, 0.42, 0.16) * bloomWide * outsideShadow * 0.11
          * uGatherReveal;

        // The dense parts of the disk hide the stars behind them.
        disk *= falloff;
        float cover = clamp(max(disk.r, max(disk.g, disk.b)) * 2.4, 0.0, 0.94);
        result.rgb *= 1.0 - cover;

        // Filmic shoulder keeps the hot inner edge from clipping flat.
        vec3 light = disk + (ring + haze) * falloff;
        light = 1.0 - exp(-light * 1.35);
        result.rgb += light;
        gl_FragColor = clamp(result, 0.0, 1.0);
      }
    `,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
  });
  material.toneMapped = false;
  return material;
}

export function createBlackHolePass(reducedMotion, { samples = 0 } = {}) {
  // Stars and clouds are authored in display space, so the scene is stored as
  // plain 8-bit premultiplied color: exactly what the canvas would receive.
  // Nothing in the sky writes depth, so the copy needs no depth buffer.
  const sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    samples,
  });
  sceneTarget.texture.generateMipmaps = false;

  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const scene = new THREE.Scene();
  const material = createCompositeMaterial(sceneTarget.texture, reducedMotion);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  scene.add(mesh);

  return {
    scene,
    camera,
    material,
    mesh,
    sceneTarget,
    reducedMotion: Boolean(reducedMotion),
    entry: calculateBlackHoleEntry(0, reducedMotion),
    active: false,
    clickTimes: [],
    progress: 0,
    flowTime: 0,
    targetRadius: BASE_TARGET_RADIUS,
    coreRadius: 0.24,
    startCoreRadius: 0.2,
    logoDiameterCss: 0,
    startCoreDiameterCss: 0,
    coreDiameterCss: 0,
    targetDiameterCss: 0,
    lensDiameterCss: 0,
    drawingBufferSize: new THREE.Vector2(1, 1),
  };
}

// Let the blade reach toward the screen edge without leaving a narrow screen.
function fitDiskToViewport(pass) {
  const { x: width, y: height } = pass.drawingBufferSize;
  const halfWidth = width / (2 * Math.max(1, Math.min(width, height)));
  pass.material.uniforms.uDiskOuter.value = THREE.MathUtils.clamp(
    (halfWidth * 0.97) / Math.max(pass.coreRadius, 0.001),
    DISK_OUTER_LIMITS[0],
    DISK_OUTER_LIMITS[1],
  );
}

export function fitBlackHoleToLogo(pass, logo) {
  const logoBounds = logo.getBoundingClientRect();
  const layout = calculateBlackHoleLayout({
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    logoWidth: logoBounds.width,
    logoHeight: logoBounds.height,
  });
  Object.assign(pass, layout);

  const { uniforms } = pass.material;
  uniforms.uTargetRadius.value = layout.targetRadius;
  uniforms.uCoreRadius.value = layout.coreRadius;
  uniforms.uStartCoreRadius.value = layout.startCoreRadius;
  fitDiskToViewport(pass);
  return layout;
}

export function resizeBlackHolePass(pass, renderer) {
  renderer.getDrawingBufferSize(pass.drawingBufferSize);
  const width = Math.max(1, Math.round(pass.drawingBufferSize.x));
  const height = Math.max(1, Math.round(pass.drawingBufferSize.y));

  pass.material.uniforms.uResolution.value.set(width, height);
  pass.material.uniforms.uCenter.value.set(width / 2, height / 2);
  fitDiskToViewport(pass);
  if (pass.active) pass.sceneTarget.setSize(width, height);
}

export function updateBlackHolePass(pass, elapsed, progress) {
  const entry = calculateBlackHoleEntry(progress, pass.reducedMotion);
  const { uniforms } = pass.material;
  pass.progress = progress;
  pass.flowTime = elapsed;
  pass.entry = entry;
  uniforms.uTime.value = elapsed;
  uniforms.uProgress.value = progress;
  uniforms.uCoreReveal.value = entry.core;
  uniforms.uRadiusReveal.value = entry.radius;
  uniforms.uLensReveal.value = entry.lens;
  uniforms.uRimReveal.value = entry.rim;
  uniforms.uDiskReveal.value = entry.disk;
  uniforms.uDimReveal.value = entry.dim;
  uniforms.uGatherReveal.value = entry.gather;
}

// Current radius of the lensed region in CSS pixels, for overlays drawn above
// the WebGL canvas. Mirrors lensRadius in the fragment shader.
export function measureBlackHoleLens(pass) {
  const minDimension = Math.max(1, Math.min(window.innerWidth, window.innerHeight));
  const core = THREE.MathUtils.lerp(pass.startCoreRadius, pass.coreRadius, pass.entry.radius);
  return THREE.MathUtils.lerp(core * 1.1, pass.targetRadius, smootherStep(pass.progress))
    * LENS_RADIUS_MULTIPLIER * minDimension;
}

export function renderBlackHolePass(pass, renderer, scene, camera) {
  renderer.setRenderTarget(pass.sceneTarget);
  renderer.clear();
  renderer.render(scene, camera);

  renderer.setRenderTarget(null);
  renderer.render(pass.scene, pass.camera);
}

export function disposeBlackHolePass(pass) {
  pass.sceneTarget.dispose();
  pass.mesh.geometry.dispose();
  pass.material.dispose();
}
