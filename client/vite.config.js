import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import * as path from "path";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue(), process.env.OMNILIST_PRIVATE_BUILD === '1' && {
    name: 'omnilist-private-assets',
    enforce: 'pre',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace(/<script [^>]*src="https:\/\/kit\.fontawesome\.com\/[^>]*><\/script>/,
          '<link rel="stylesheet" href="./src/assets/private-icons.css">')
      },
    },
  }],
  css: process.env.OMNILIST_PRIVATE_BUILD === '1' ? {
    postcss: {plugins: [{
      postcssPlugin: 'omnilist-local-fonts',
      AtRule: {import(rule) { if (rule.params.includes('fonts.googleapis.com/')) rule.remove() }},
    }]},
  } : {},
  resolve: {
    alias: {
      '@omni/shared': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    emptyOutDir: true,
    outDir: path.resolve(__dirname, '../server/public'),
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:5000'
      }
    }
  }
})
