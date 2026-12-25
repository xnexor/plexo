import type { FinchFetchApi } from './index'

declare global {
  interface Window {
    finchFetch: FinchFetchApi
  }
}
