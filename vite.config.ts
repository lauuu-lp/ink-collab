import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  optimizeDeps: {
    include: ['pdfjs-dist'],  //lo meto para que no me recargue todo el tiempo la pagina con cada pdf subido
  },
});
