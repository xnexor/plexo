import './assets/main.css'

import { initRendererI18n } from './i18n'

// No crash reporting SDK is loaded in the renderer.
async function start(): Promise<void> {
  await initRendererI18n(window.finchFetch.initialState.language)
  await import('./renderApp')
}

void start()
