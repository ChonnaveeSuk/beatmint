import { useEffect, useRef } from 'react'
import { type BossForm, bossSprite, drawSprite } from './boss'

/**
 * A level's boss, drawn from its seed. CSS decides the size; the pixels stay sharp. A later
 * form of a Boss Rush is drawn on a larger grid and shown larger (`boss-form-2`, `boss-form-3`).
 */
export function BossSprite({ seed, form = 1, className = '' }: { seed: string; form?: BossForm; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (canvas.current) drawSprite(canvas.current, bossSprite(seed, form))
  }, [seed, form])
  return <canvas ref={canvas} className={`boss-sprite boss-form-${form} ${className}`.trim()} data-testid="boss-sprite" data-form={form} aria-hidden="true" />
}
