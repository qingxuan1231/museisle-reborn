import '@fontsource-variable/inter'
import './styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { DragPreview } from './components/sidebar/DragPreview'
import { applyThemeToDocument } from './store/useAppStore'

applyThemeToDocument('light')

const rootElement = document.getElementById('root')
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      {import.meta.env.DEV &&
      new URLSearchParams(window.location.search).has('dragPreview') ? (
        <DragPreview />
      ) : (
        <App />
      )}
    </StrictMode>
  )
}
