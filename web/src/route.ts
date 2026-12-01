import { useEffect, useState } from 'react'

export type Route = { name: 'home' } | { name: 'levels' } | { name: 'creator' } | { name: 'level'; id: number }

/** `#/level/12`, `#/levels`, `#/creator`; anything else is the home screen. */
export function parseRoute(hash: string): Route {
  const level = /^#\/level\/([1-9]\d{0,8})$/.exec(hash)
  if (level) return { name: 'level', id: Number(level[1]) }
  if (hash === '#/levels') return { name: 'levels' }
  if (hash === '#/creator') return { name: 'creator' }
  return { name: 'home' }
}

export function navigate(hash: string): void {
  if (hash) window.location.hash = hash
  else history.pushState(null, '', window.location.pathname + window.location.search)
  window.dispatchEvent(new HashChangeEvent('hashchange'))
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash))
  useEffect(() => {
    const update = () => setRoute(parseRoute(window.location.hash))
    window.addEventListener('hashchange', update)
    window.addEventListener('popstate', update)
    return () => {
      window.removeEventListener('hashchange', update)
      window.removeEventListener('popstate', update)
    }
  }, [])
  return route
}
