/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/index.html', './src/renderer/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Mission Control palette: orange = activity/selection, lime = live/healthy.
        base: '#090a09',
        tile: '#111311',
        tile2: '#181a17',
        line: '#20231f',
        line2: '#2e312b',
        fg: '#e8e9e3',
        mute: '#6f726b',
        dim: '#3b3e39',
        signal: '#ff5b1a',
        live: '#d6ff3d',
        warn: '#ffc53d',
        fault: '#ff6b6b',
        // Loaded-model green (status lights).
        ok: '#3ddc84'
      },
      fontFamily: {
        sans: ['-apple-system', 'BlinkMacSystemFont', '"SF Pro Text"', 'Inter', '"Segoe UI"', 'sans-serif'],
        mono: ['"SF Mono"', 'ui-monospace', 'Menlo', 'monospace']
      },
      borderRadius: {
        tile: '18px'
      },
      boxShadow: {
        'glow-live': '0 0 8px #d6ff3d',
        'glow-signal': '0 0 8px #ff5b1a'
      }
    }
  },
  plugins: []
}
