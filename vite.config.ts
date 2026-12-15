import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: true,
  },
  optimizeDeps: {
    include: ['fflate', 'jspdf'], //para que no me recargue la pagina con pdf o con ink
  },
});
