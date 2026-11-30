import { describe, it, expect } from 'vitest'
import { collectTexturePaths } from './texturePaths'

/**
 * テクスチャの集め方 (#36)。JSON は実物を写さず、形だけを真似た小さな物を使う (取りに行かない)。
 */

const model = (name: string) => ({ model: `minecraft:block/${name}` })
const STATES = {
  repeater: { variants: { 'locked=false,powered=false': model('rep_off'), 'locked=true,powered=false': model('rep_locked') } },
  stone: { variants: { '': model('plain') } },
}
const MODELS = {
  'block/rep_off': { parent: 'minecraft:block/base', textures: { top: 'minecraft:block/rep_top' } },
  'block/rep_locked': { parent: 'minecraft:block/base', textures: { top: 'minecraft:block/rep_top', lock: 'minecraft:block/lock_bar' } },
  'block/base': { textures: { slab: 'block/rep_slab', particle: '#slab' } },
  plain: { textures: { all: 'block/plain' } },
}

describe('テクスチャの集め方 (collectTexturePaths)', () => {
  it('リピーターの locked=true のモデルのテクスチャも集める (外すと、ロックの棒が市松になる)', () => {
    expect([...collectTexturePaths(['minecraft:repeater'], STATES, MODELS)].sort())
      .toEqual(['block/lock_bar', 'block/rep_slab', 'block/rep_top'])
  })

  it('使わないブロックのテクスチャは集めない。モデルの鍵は block/ の有無のどちらでも引ける', () => {
    expect([...collectTexturePaths(['stone'], STATES, MODELS)]).toEqual(['block/plain'])
    expect([...collectTexturePaths(['unknown_block'], STATES, MODELS)]).toEqual([])
  })
})
