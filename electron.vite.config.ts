import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const shared = { '@shared': resolve('src/shared') }

export default defineConfig({
  main: {
    resolve: { alias: shared }
  },
  preload: {
    resolve: { alias: shared }
  },
  renderer: {
    resolve: {
      alias: {
        ...shared,
        '@renderer': resolve('src/renderer/src'),
        '@assets': resolve('assets')
      }
    },
    // 감자 PNG는 프로젝트 루트의 assets/ 에 있으므로 dev 서버가 읽을 수 있게 허용한다.
    server: { fs: { allow: [resolve('.')] } },
    plugins: [react(), tailwindcss()]
  }
})
