import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss()],
  build: {
    sourcemap: false,
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'renderer', test: /node_modules[\\/]react-dom[\\/]/ }] } },
    },
  },
});
