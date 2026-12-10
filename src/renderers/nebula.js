import * as THREE from 'three';

const LATTICE = 64;
const MASK = LATTICE - 1;

// Seeded value noise on a wrapping lattice, summed over octaves. This runs a
// few million times while the clouds bake, so it stays branch-free and flat.
function createNoise(seed) {
  const lattice = new Float32Array(LATTICE * LATTICE);
  let state = (seed + 1) * 7919;
  for (let index = 0; index < lattice.length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    lattice[index] = state / 0x100000000;
  }
  return function fbm(x, y, octaves) {
    let value = 0;
    let amplitude = 0.5;
    for (let octave = 0; octave < octaves; octave += 1) {
      const ix = Math.floor(x);
      const iy = Math.floor(y);
      const fx = x - ix;
      const fy = y - iy;
      const sx = fx * fx * (3 - 2 * fx);
      const sy = fy * fy * (3 - 2 * fy);
      const row = (iy & MASK) * LATTICE;
      const nextRow = ((iy + 1) & MASK) * LATTICE;
      const column = ix & MASK;
      const nextColumn = (ix + 1) & MASK;
      const top = lattice[row + column];
      const bottom = lattice[nextRow + column];
      const upper = top + (lattice[row + nextColumn] - top) * sx;
      const lower = bottom + (lattice[nextRow + nextColumn] - bottom) * sx;
      value += (upper + (lower - upper) * sy) * amplitude;
      x = x * 2.03 + 17.1;
      y = y * 2.03 + 9.7;
      amplitude *= 0.5;
    }
    // Normalize by the summed amplitudes: 1 - 0.5^octaves.
    return value / (1 - amplitude * 2);
  };
}

const smoothstep = (low, high, value) => {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
};

// Bake the cloud detail once. Animation only moves/scales the sprites, keeping
// the ambient universe inexpensive even on the compact GPU tier.
//
// Each cloud is domain-warped noise: billowing bodies, brighter wisps along
// the folds, an irregular outline, and a second tint toward its thin edges.
export function createNebulaTexture(color, seed, { size = 192, accent = color } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const pixels = context.createImageData(size, size);
  const body = color.split(',').map(Number);
  const fringe = accent.split(',').map(Number);
  const fbm = createNoise(seed);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = x / size;
      const ny = y / size;
      const warpX = fbm(nx * 2.6 + 3.1, ny * 2.6 + 7.9, 2) - 0.5;
      const warpY = fbm(nx * 2.6 + 11.4, ny * 2.6 + 1.7, 2) - 0.5;
      const px = nx * 3.4 + warpX * 2.6;
      const py = ny * 3.4 + warpY * 2.6;
      const density = fbm(px, py, 4);
      // Ridges of a second field trace brighter folds through the cloud.
      const ridge = 1 - Math.abs(fbm(px * 1.9 + 23.5, py * 1.9 + 4.2, 3) - 0.5) * 2;
      const wisps = smoothstep(0.5, 0.98, ridge);
      const distance = Math.hypot(nx - 0.5, ny - 0.5) * 2;
      // The warped outline keeps the cloud from reading as a disc; the plain
      // radial term guarantees it is empty before the sprite's square border.
      const outline = (1 - smoothstep(0.3, 0.96, distance + (warpX + warpY) * 0.7))
        * (1 - smoothstep(0.72, 0.98, distance));
      const billow = smoothstep(0.34, 0.74, density);
      const alpha = outline * billow * (0.42 + wisps * 0.3);
      // Dense cores keep the body tint and brighten; thin gas drifts to the accent.
      const tint = smoothstep(0.42, 0.7, density);
      const lift = 0.84 + billow * 0.3 + wisps * 0.22;
      const offset = (y * size + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const mixed = fringe[channel] + (body[channel] - fringe[channel]) * tint;
        pixels.data[offset + channel] = Math.min(255, mixed * lift);
      }
      pixels.data[offset + 3] = 255 * Math.min(1, alpha);
    }
  }
  context.putImageData(pixels, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  // Display-space color, passed through untouched (see webgl.js).
  texture.colorSpace = THREE.NoColorSpace;
  return texture;
}
