import { useEffect, useRef } from 'react'
import { bossSprite, drawSprite } from './boss'

/** A level's boss, drawn from its seed. CSS decides the size; the pixels stay sharp. */
export function BossSprite({ seed, className = '' }: { seed: string; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (canvas.current) drawSprite(canvas.current, bossSprite(seed))
  }, [seed])
  return <canvas ref={canvas} className={`boss-sprite ${className}`.trim()} data-testid="boss-sprite" aria-hidden="true" />
}
