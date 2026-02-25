import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import PromptFormatter from './prompt-formatter'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <PromptFormatter />
  </StrictMode>,
)
