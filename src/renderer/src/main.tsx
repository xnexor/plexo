import './assets/main.css'

import { initRendererI18n } from './i18n'

// Plexo Babak (personal fork): no crash reporting SDK is loaded in the renderer.
async function start(): Promise<void> {
  await initRendererI18n(window.plexo.initialState.language)
  await import('./renderApp')
}

void start()
