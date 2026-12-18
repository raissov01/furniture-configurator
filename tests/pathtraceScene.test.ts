import { describe, expect, it } from 'vitest'
import {
  BoxGeometry, Color, DirectionalLight, Group, InstancedMesh, LineBasicMaterial, LineSegments, Matrix4, Mesh,
  MeshStandardMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Scene, ShaderMaterial, ShadowMaterial, Vector3,
} from 'three'
import { buildPathtraceScene, cloneCamera, cloneVisible, syncLightTargets, toPathtraceNode } from '../lib/pathtraceScene'
import { PATHTRACE_BACKGROUND_FALLBACK, PATHTRACE_FLOOR_USERDATA, PATHTRACE_HIDE_USERDATA } from '../src/core/render/pathtrace'
import type { Light } from 'three'

const box = new BoxGeometry(1, 1, 1)
const standard = () => new MeshStandardMaterial({ color: '#ffffff' })

function worldPositions(scene: Scene): Vector3[] {
  scene.updateMatrixWorld(true)
  const out: Vector3[] = []
  scene.traverse((o) => { if ((o as Mesh).isMesh) out.push(new Vector3().setFromMatrixPosition(o.matrixWorld)) })
  return out
}

describe('toPathtraceNode', () => {
  it('меш пен материал түрлерін береді, Shader/Shadow жалауларын қосады', () => {
    const node = toPathtraceNode(new Mesh(box, [new ShadowMaterial(), standard()]))
    expect(node.isMesh).toBe(true)
    expect(node.materialTypes).toEqual(expect.arrayContaining(['ShadowMaterial', 'MeshStandardMaterial']))
    expect(toPathtraceNode(new Mesh(box, new ShaderMaterial())).materialTypes).toContain('ShaderMaterial')
    expect(toPathtraceNode(new LineSegments()).isLine).toBe(true)
  })
})

describe('cloneVisible', () => {
  function liveScene() {
    const scene = new Scene()
    const furniture = new Group()
    furniture.name = 'ar-furniture'
    furniture.add(new Mesh(box, standard()))
    scene.add(furniture)
    const helper = new Group()
    helper.userData = { ...PATHTRACE_HIDE_USERDATA }
    helper.add(new Mesh(box, standard()))
    scene.add(helper)
    scene.add(new Mesh(box, new ShaderMaterial()))
    scene.add(new Mesh(new PlaneGeometry(1, 1), new ShadowMaterial()))
    scene.add(new LineSegments(box, new LineBasicMaterial()))
    const hidden = new Mesh(box, standard())
    hidden.visible = false
    scene.add(hidden)
    return scene
  }

  it('қызметтік, сызық, көлеңке, көрінбейтін түйіндер өтпейді, қалыпты меш қалады', () => {
    const live = liveScene()
    const copy = new Scene()
    cloneVisible(live, copy)
    expect(copy.children).toHaveLength(1)
    expect(copy.children[0]!.name).toBe('ar-furniture')
    expect(copy.children[0]!.children).toHaveLength(1)
  })

  it('тірі сахна өзгермейді; геометрия мен материал ортақ', () => {
    const live = liveScene()
    const before = live.children.map((c) => ({ uuid: c.uuid, visible: c.visible, userData: JSON.stringify(c.userData), parent: c.parent }))
    const copy = new Scene()
    cloneVisible(live, copy)
    expect(live.children).toHaveLength(6)
    expect(live.children.map((c) => ({ uuid: c.uuid, visible: c.visible, userData: JSON.stringify(c.userData), parent: c.parent }))).toEqual(before)
    const liveMesh = live.children[0]!.children[0] as Mesh
    const copyMesh = copy.children[0]!.children[0] as Mesh
    expect(copyMesh).not.toBe(liveMesh)
    expect(copyMesh.geometry).toBe(liveMesh.geometry)
    expect(copyMesh.material).toBe(liveMesh.material)
    expect(liveMesh.parent).toBe(live.children[0])
  })

  it('InstancedMesh N жеке мешке ашылады, әлемдік орны дәл (топ трансформы × instance)', () => {
    const live = new Scene()
    const instanced = new InstancedMesh(box, standard(), 3)
    instanced.count = 2 // count құрметтеледі: үшіншісі салынбайды
    instanced.position.set(10, 0, 0)
    instanced.setMatrixAt(0, new Matrix4().makeTranslation(1, 2, 3))
    instanced.setMatrixAt(1, new Matrix4().makeTranslation(0, 5, 0))
    instanced.setMatrixAt(2, new Matrix4().makeTranslation(99, 99, 99))
    const holder = new Group()
    holder.position.set(0, 0, 100)
    holder.add(instanced)
    live.add(holder)
    live.updateMatrixWorld(true)

    const copy = new Scene()
    cloneVisible(live, copy)
    const positions = worldPositions(copy)
    expect(positions).toHaveLength(2)
    expect(positions[0]!.toArray()).toEqual([11, 2, 103])
    expect(positions[1]!.toArray()).toEqual([10, 5, 100])
    copy.traverse((o) => { if ((o as Mesh).isMesh) expect((o as { isInstancedMesh?: boolean }).isInstancedMesh).toBeUndefined() })
  })

  it('instanceColor материал түсіне көбейтіледі, тірі материал өзгермейді', () => {
    const live = new Scene()
    const material = new MeshStandardMaterial({ color: '#ffffff' })
    const instanced = new InstancedMesh(box, material, 2)
    instanced.setColorAt(0, new Color(1, 0, 0))
    instanced.setColorAt(1, new Color(0, 1, 0))
    live.add(instanced)
    const copy = new Scene()
    cloneVisible(live, copy)
    const meshes: Mesh[] = []
    copy.traverse((o) => { if ((o as Mesh).isMesh) meshes.push(o as Mesh) })
    expect((meshes[0]!.material as MeshStandardMaterial).color.toArray()).toEqual([1, 0, 0])
    expect((meshes[1]!.material as MeshStandardMaterial).color.toArray()).toEqual([0, 1, 0])
    expect(material.color.toArray()).toEqual([1, 1, 1])
  })

  it('белгіленген InstancedMesh (DrillMarkers) ашылмайды', () => {
    const live = new Scene()
    const markers = new InstancedMesh(box, standard(), 4)
    markers.userData = { ...PATHTRACE_HIDE_USERDATA }
    live.add(markers)
    const copy = new Scene()
    cloneVisible(live, copy)
    expect(copy.children).toHaveLength(0)
  })
})

describe('syncLightTargets', () => {
  it('көшірме жарықтың target-і тірі target-тің әлемдік орнына барады', () => {
    const live = new Scene()
    const light = new DirectionalLight()
    light.position.set(0, 5, 0)
    light.target.position.set(2, 0, 3)
    const holder = new Group()
    holder.position.set(10, 0, 0)
    holder.add(light.target)
    live.add(holder, light)
    live.updateMatrixWorld(true)
    const copy = new Scene()
    const pairs: [Light, Light][] = []
    cloneVisible(live, copy, pairs)
    expect(pairs).toHaveLength(1)
    syncLightTargets(pairs)
    const target = (pairs[0]![1] as DirectionalLight).target
    expect(new Vector3().setFromMatrixPosition(target.matrixWorld).toArray()).toEqual([12, 0, 3])
  })
})

describe('cloneCamera', () => {
  it('перспектива aspect-і шығыс өлшеміне; түпнұсқа өзгермейді', () => {
    const live = new PerspectiveCamera(50, 1, 0.1, 100)
    const copy = cloneCamera(live, 1600, 800) as PerspectiveCamera
    expect(copy.aspect).toBe(2)
    expect(live.aspect).toBe(1)
  })
  it('ортографиялық: биіктік сақталады, ені aspect-ке сай', () => {
    const live = new OrthographicCamera(-1, 1, 1, -1)
    const copy = cloneCamera(live, 400, 200) as OrthographicCamera
    expect(copy.top - copy.bottom).toBe(2)
    expect(copy.right - copy.left).toBe(4)
    expect(live.right).toBe(1)
  })
})

describe('buildPathtraceScene', () => {
  it('түс фонын көшіреді, терезе жарығын жиһаз габаритінен қосады', () => {
    const live = new Scene()
    live.background = new Color('#eceae6')
    const furniture = new Group()
    furniture.name = 'ar-furniture'
    const mesh = new Mesh(box, standard())
    mesh.position.set(0, 1, 0)
    furniture.add(mesh)
    live.add(furniture)
    const built = buildPathtraceScene(live, new PerspectiveCamera(), { width: 100, height: 50 })
    expect(built.windowLight).not.toBeNull()
    expect(built.scene.children).toContain(built.windowLight)
    expect((built.scene.background as Color).getHexString()).toBe('eceae6')
    expect(live.children).toHaveLength(1)
    expect(live.background).not.toBe(built.scene.background)
  })
  it('бос сахнада терезе жарығы жоқ', () => {
    expect(buildPathtraceScene(new Scene(), new PerspectiveCamera(), { width: 10, height: 10 }).windowLight).toBeNull()
  })
})

describe('buildPathtraceScene: фон мен еден', () => {
  const furnitureScene = () => {
    const live = new Scene()
    const furniture = new Group()
    furniture.name = 'ar-furniture'
    const mesh = new Mesh(box, standard())
    mesh.position.set(0, 1, 0)
    furniture.add(mesh)
    live.add(furniture)
    return live
  }
  const size = { width: 100, height: 50 }

  it('Color емес фон — бейтарап студия түсі', () => {
    const live = furnitureScene() // background = null
    const built = buildPathtraceScene(live, new PerspectiveCamera(), size)
    expect((built.scene.background as Color).getHexString()).toBe(PATHTRACE_BACKGROUND_FALLBACK.slice(1))
    expect(live.background).toBeNull()
  })

  it('еден белгісі жоқ — қосымша еден бөлме еденінде (y=0), тірі сахна өзгермейді', () => {
    const live = furnitureScene()
    const built = buildPathtraceScene(live, new PerspectiveCamera(), size)
    expect(built.floor).not.toBeNull()
    expect(built.scene.children).toContain(built.floor)
    expect(built.floor!.position.y).toBeCloseTo(0, 5) // бокс 1×1×1, төменгі шеті 0.5 (ауада) → еден бәрібір y=0
    expect(live.children).toHaveLength(1)
  })

  it('белгіленген нақты еден көшірмеде бар — қосымша еден жоқ', () => {
    const live = furnitureScene()
    const room = new Mesh(new PlaneGeometry(4, 4), standard())
    room.userData = { ...PATHTRACE_FLOOR_USERDATA }
    live.add(room)
    const built = buildPathtraceScene(live, new PerspectiveCamera(), size)
    expect(built.floor).toBeNull()
  })

  it('еден жалауы бар, бірақ жасырын (көшірмеге түспеген) — қосымша еден қосылады', () => {
    const live = furnitureScene()
    const room = new Mesh(new PlaneGeometry(4, 4), standard())
    room.userData = { ...PATHTRACE_FLOOR_USERDATA }
    room.visible = false
    live.add(room)
    expect(buildPathtraceScene(live, new PerspectiveCamera(), size).floor).not.toBeNull()
  })
})
