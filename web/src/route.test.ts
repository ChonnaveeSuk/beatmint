import { describe, expect, it } from 'vitest'
import { parseRoute } from './route'

describe('parseRoute', () => {
  it('reads the level id', () => {
    expect(parseRoute('#/level/12')).toEqual({ name: 'level', id: 12 })
  })

  it('knows the list and creator pages', () => {
    expect(parseRoute('#/levels')).toEqual({ name: 'levels' })
    expect(parseRoute('#/creator')).toEqual({ name: 'creator' })
  })

  it('sends everything else home', () => {
    for (const hash of ['', '#', '#/level/', '#/level/0', '#/level/abc', '#/level/1/extra', '#/level/-3', '#/level/99999999999', '#/nope']) {
      expect(parseRoute(hash)).toEqual({ name: 'home' })
    }
  })
})
