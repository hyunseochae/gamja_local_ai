import type { PotatoApi } from '@shared/types'

declare global {
  interface Window {
    potato: PotatoApi
  }
}

export {}
