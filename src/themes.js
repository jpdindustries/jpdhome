export const THEMES = Object.freeze({
  base: {
    id: 'base',
    starCount: 1_337,
    starShape: 'circle',
    background: '#16161d',
    backgroundRgb: '22, 22, 29',
    nebula: ['255, 24, 86', '110, 62, 210', '24, 128, 152'],
    nebulaAnchors: [[0.18, 0.24], [0.8, 0.7], [0.86, 0.14]],
    nebulaRadius: 0.72,
    nebulaAlpha: 0.11,
    starColors: ['200, 210, 255', '255, 245, 205', '255, 182, 182'],
  },
  retro: {
    id: 'retro',
    starCount: 720,
    starShape: 'pixel',
    background: '#0d0d14',
    backgroundRgb: '13, 13, 20',
    nebula: ['210, 24, 70', '86, 40, 150'],
    nebulaAnchors: [[0.18, 0.24], [0.78, 0.68]],
    nebulaRadius: 0.62,
    nebulaAlpha: 0.3,
    starColors: ['200, 210, 255', '255, 245, 205', '255, 182, 182'],
  },
  rgb: {
    id: 'rgb',
    starCount: 1_900,
    starShape: 'pixel',
    background: '#03020d',
    backgroundRgb: '3, 2, 13',
    nebula: ['255, 44, 236', '0, 255, 240', '84, 82, 255', '255, 112, 0'],
    nebulaAnchors: [[0.18, 0.24], [0.78, 0.68], [0.48, 0.48], [0.9, 0.2]],
    nebulaRadius: 0.64,
    nebulaAlpha: 0.18,
    starColors: [
      '255, 44, 236',
      '0, 235, 255',
      '255, 245, 0',
      '40, 255, 84',
      '255, 0, 64',
      '255, 128, 0',
      '150, 132, 255',
    ],
  },
});

export function getTheme(id) {
  return THEMES[id] || THEMES.base;
}
