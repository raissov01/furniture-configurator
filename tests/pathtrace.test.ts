import { describe, expect, it } from 'vitest'
import {
  PATHTRACE_FLOOR_KEY, PATHTRACE_FLOOR_USERDATA, PATHTRACE_HIDE_KEY, PATHTRACE_HIDE_USERDATA, PATHTRACE_QUALITIES, clampPathtraceSamples, pathtraceCleanState, pathtraceOutputSize,
  pathtraceFloorPlan, pathtraceProgress, pathtraceSupport, pathtraceWindowLight, shouldHideForPathtrace,
} from '../src/core/render/pathtrace'
import type { PathtraceNode } from '../src/core/render/pathtrace'

const mesh = (over: Partial<PathtraceNode> = {}): PathtraceNode =>
  ({ type: 'Mesh', isMesh: true, userData: {}, materialTypes: ['MeshStandardMaterial'], ...over })

describe('shouldHideForPathtrace', () => {
  it('қарапайым меш көрінеді', () => {
    expect(shouldHideForPathtrace(mesh())).toBe(false)
  })
  it('жалауы бар объект жасырылады, жалған мәні — жоқ', () => {
    expect(shouldHideForPathtrace(mesh({ userData: { [PATHTRACE_HIDE_KEY]: true } }))).toBe(true)
    expect(shouldHideForPathtrace(mesh({ userData: { [PATHTRACE_HIDE_KEY]: false } }))).toBe(false)
    expect(shouldHideForPathtrace(mesh({ userData: { [PATHTRACE_HIDE_KEY]: 'yes' } }))).toBe(false)
  })
  it('сызық, нүкте, спрайт жасырылады', () => {
    for (const type of ['Line', 'LineSegments', 'LineLoop', 'Points', 'Sprite']) {
      expect(shouldHideForPathtrace({ type, userData: {}, materialTypes: [] })).toBe(true)
    }
    expect(shouldHideForPathtrace({ type: 'X', isLine: true, userData: {}, materialTypes: [] })).toBe(true)
    expect(shouldHideForPathtrace({ type: 'X', isPoints: true, userData: {}, materialTypes: [] })).toBe(true)
    expect(shouldHideForPathtrace({ type: 'X', isSprite: true, userData: {}, materialTypes: [] })).toBe(true)
  })
  it('көлеңке/шейдер материалды меш жасырылады, көпматериалды болса да', () => {
    for (const type of ['ShadowMaterial', 'ShaderMaterial', 'RawShaderMaterial']) {
      expect(shouldHideForPathtrace(mesh({ materialTypes: [type] }))).toBe(true)
      expect(shouldHideForPathtrace(mesh({ materialTypes: ['MeshStandardMaterial', type] }))).toBe(true)
    }
  })
  it('меш емес группа қызметтік материалсыз да көрінеді (жасыру тек мешке)', () => {
    expect(shouldHideForPathtrace({ type: 'Group', userData: {}, materialTypes: ['ShaderMaterial'] })).toBe(false)
  })
})

describe('pathtraceSupport', () => {
  it('WebGL2 жоқ / float жоқ', () => {
    expect(pathtraceSupport({ webgl2: false, colorBufferFloat: true, mobile: false })).toEqual({ ok: false, reason: 'noWebgl2' })
    expect(pathtraceSupport({ webgl2: true, colorBufferFloat: false, mobile: false })).toEqual({ ok: false, reason: 'noFloat' })
    expect(pathtraceSupport({ webgl2: false, colorBufferFloat: false, mobile: true })).toEqual({ ok: false, reason: 'noWebgl2' })
  })
  it('десктоп және мобиль шектері', () => {
    expect(pathtraceSupport({ webgl2: true, colorBufferFloat: true, mobile: false }))
      .toEqual({ ok: true, maxSamples: 1024, renderScale: 1, maxWidth: 1600 })
    expect(pathtraceSupport({ webgl2: true, colorBufferFloat: true, mobile: true }))
      .toEqual({ ok: true, maxSamples: 256, renderScale: 0.5, maxWidth: 900 })
  })
})

describe('clampPathtraceSamples', () => {
  const desktop = pathtraceSupport({ webgl2: true, colorBufferFloat: true, mobile: false })
  const mobile = pathtraceSupport({ webgl2: true, colorBufferFloat: true, mobile: true })
  it('шекке қысады', () => {
    expect(clampPathtraceSamples(512, desktop)).toBe(512)
    expect(clampPathtraceSamples(4096, desktop)).toBe(1024)
    expect(clampPathtraceSamples(1024, mobile)).toBe(256)
  })
  it('нөл, теріс, NaN, бөлшек', () => {
    expect(clampPathtraceSamples(0, desktop)).toBe(1)
    expect(clampPathtraceSamples(-5, desktop)).toBe(1)
    expect(clampPathtraceSamples(Number.NaN, desktop)).toBe(1)
    expect(clampPathtraceSamples(300.9, desktop)).toBe(300)
  })
  it('қолдаусыз құрылғыда 0', () => {
    expect(clampPathtraceSamples(256, { ok: false, reason: 'noWebgl2' })).toBe(0)
  })
  it('сапа тізімі өсу ретімен', () => {
    expect(PATHTRACE_QUALITIES.map((q) => q.samples)).toEqual([256, 512, 1024])
  })
})

describe('pathtraceProgress', () => {
  it('пайыз бүтін әрі 0..100', () => {
    expect(pathtraceProgress(0, 256)).toBe(0)
    expect(pathtraceProgress(1, 256)).toBe(0)
    expect(pathtraceProgress(128, 256)).toBe(50)
    expect(pathtraceProgress(255, 256)).toBe(99)
    expect(pathtraceProgress(256, 256)).toBe(100)
    expect(pathtraceProgress(999, 256)).toBe(100)
  })
  it('жарамсыз мақсат/үлгі', () => {
    expect(pathtraceProgress(10, 0)).toBe(0)
    expect(pathtraceProgress(10, -3)).toBe(0)
    expect(pathtraceProgress(-4, 100)).toBe(0)
    expect(pathtraceProgress(Number.NaN, 100)).toBe(0)
  })
})

describe('pathtraceOutputSize', () => {
  it('кішкентай canvas өзгермейді', () => {
    expect(pathtraceOutputSize(800, 600, 1600)).toEqual({ width: 800, height: 600 })
  })
  it('үлкені пропорциямен кішірейеді', () => {
    expect(pathtraceOutputSize(3200, 1800, 1600)).toEqual({ width: 1600, height: 900 })
    expect(pathtraceOutputSize(1200, 2400, 900)).toEqual({ width: 900, height: 1800 })
  })
  it('бүтін, 0 емес', () => {
    const out = pathtraceOutputSize(1601, 7, 1600)
    expect(Number.isInteger(out.width) && Number.isInteger(out.height)).toBe(true)
    expect(out.height).toBeGreaterThanOrEqual(1)
    expect(pathtraceOutputSize(0, 0, 1600)).toEqual({ width: 1, height: 1 })
    expect(pathtraceOutputSize(-5, 10, 1600)).toEqual({ width: 1, height: 10 })
    expect(pathtraceOutputSize(100, 100, 0)).toEqual({ width: 1, height: 1 })
  })
})

describe('pathtraceWindowLight', () => {
  const box = { min: { x: 0, y: 0, z: 0 }, max: { x: 0.6, y: 2, z: 0.45 } }
  it('жиһаз центріне қарайды, сол-алды-жоғарыда тұрады', () => {
    const light = pathtraceWindowLight(box)
    expect(light.target).toEqual({ x: 0.3, y: 1, z: 0.225 })
    expect(light.position.x).toBeLessThan(light.target.x)
    expect(light.position.y).toBeGreaterThan(light.target.y)
    expect(light.position.z).toBeGreaterThan(light.target.z)
    expect(light.width).toBeGreaterThan(0)
    expect(light.height).toBeGreaterThan(0)
    expect(light.intensity).toBeGreaterThan(0)
  })
  it('нөлдік және теріс өлшемде де ақырлы оң мәндер', () => {
    for (const b of [
      { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
      { min: { x: 2, y: 2, z: 2 }, max: { x: 0, y: 0, z: 0 } },
    ]) {
      const light = pathtraceWindowLight(b)
      for (const value of [light.width, light.height, light.intensity, light.position.x, light.position.y, light.position.z]) {
        expect(Number.isFinite(value)).toBe(true)
      }
      expect(light.width).toBeGreaterThan(0)
      expect(light.intensity).toBeGreaterThan(0)
    }
  })
  it('үлкен жиһазда терезе алыстайды', () => {
    const small = pathtraceWindowLight(box)
    const big = pathtraceWindowLight({ min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 3, z: 4 } })
    const dist = (l: ReturnType<typeof pathtraceWindowLight>) => Math.hypot(l.position.x - l.target.x, l.position.y - l.target.y, l.position.z - l.target.z)
    expect(dist(big)).toBeGreaterThan(dist(small))
  })
})

describe('pathtraceCleanState', () => {
  it('тазалау патчі қызметтік көріністі өшіреді, restore бастапқыны қайтарады', () => {
    const original = { xray: true, viewMode: 'wire' as const, showDrilling: true, selected: 'n1', showDimensions: true }
    const { clean, restore } = pathtraceCleanState(original)
    expect(clean).toEqual({ xray: false, viewMode: 'solid', showDrilling: false, selected: null, showDimensions: false })
    expect(restore).toEqual(original)
    expect(restore).not.toBe(original)
  })
})

describe('PATHTRACE_HIDE_USERDATA', () => {
  it('қатырылған: ортақ объектіні кездейсоқ бүлдіруге болмайды', () => {
    expect(Object.isFrozen(PATHTRACE_HIDE_USERDATA)).toBe(true)
    expect(PATHTRACE_HIDE_USERDATA[PATHTRACE_HIDE_KEY]).toBe(true)
  })
})

describe('pathtraceFloorPlan', () => {
  const box = { min: { x: 1, y: -0.05, z: 2 }, max: { x: 3, y: 2.5, z: 4 } }
  it('нақты еден бар — қосымша еден жоқ', () => {
    expect(pathtraceFloorPlan({ hasRealFloor: true, box })).toBeNull()
  })
  it('еден жоқ — жиһаз табанында, габарит центрінде, үлкен мат жазықтық', () => {
    const plan = pathtraceFloorPlan({ hasRealFloor: false, box })!
    expect(plan.y).toBe(-0.05)
    expect(plan.centre).toEqual({ x: 2, z: 3 })
    expect(plan.size).toBeGreaterThanOrEqual(30)
    expect(plan.metalness).toBe(0)
    expect(plan.roughness).toBeGreaterThanOrEqual(0.9)
  })
  it('тек ілмелі шкаф (габарит ауада) — еден бәрібір y=0-де, ауада емес', () => {
    const wallOnly = { min: { x: 0, y: 1.4, z: 0 }, max: { x: 2, y: 2.1, z: 0.3 } }
    expect(pathtraceFloorPlan({ hasRealFloor: false, box: wallOnly })!.y).toBe(0)
  })
  it('бос/жарамсыз габарит — null', () => {
    const inf = Number.POSITIVE_INFINITY
    expect(pathtraceFloorPlan({ hasRealFloor: false, box: { min: { x: inf, y: inf, z: inf }, max: { x: -inf, y: -inf, z: -inf } } })).toBeNull()
    expect(pathtraceFloorPlan({ hasRealFloor: false, box: { min: { x: 0, y: Number.NaN, z: 0 }, max: { x: 1, y: 1, z: 1 } } })).toBeNull()
  })
  it('жалау қатырылған', () => {
    expect(Object.isFrozen(PATHTRACE_FLOOR_USERDATA)).toBe(true)
    expect(PATHTRACE_FLOOR_USERDATA[PATHTRACE_FLOOR_KEY]).toBe(true)
  })
})
