import { createSignal } from "solid-js"

const KEY = "opencode.active-model-provider"
const stored = () => {
  if (typeof localStorage === "undefined") return undefined
  return localStorage.getItem(KEY) ?? undefined
}

// Provider of the model the visible composer will use; the titlebar shows that provider's quota.
// Remembered so pages without a composer (home) keep showing the last used provider.
const [activeModelProvider, setProvider] = createSignal<string | undefined>(stored())

export { activeModelProvider }

export function setActiveModelProvider(provider: string) {
  if (activeModelProvider() === provider) return
  setProvider(provider)
  if (typeof localStorage !== "undefined") localStorage.setItem(KEY, provider)
}
