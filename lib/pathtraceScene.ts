/**
 * Path tracing үшін сахна көшірмесін құру: тек `three`, браузерге қатысы жоқ
 * (WebGL/DOM керек емес), сондықтан Node-та тестіленеді.
 *
 * Тірі R3F сахнасы ЕШҚАШАН өзгермейді: біз тек оқимыз да, жеке `Scene` құрамыз.
 */

import {
  Box3, Color, Group, Light, Mesh, MeshStandardMaterial, Object3D, PlaneGeometry, OrthographicCamera, PerspectiveCamera, RectAreaLight, Scene, Vector3,
} from 'three'
import type { Camera, DirectionalLight, InstancedMesh, Material, SpotLight } from 'three'
import {
  PATHTRACE_BACKGROUND_FALLBACK, PATHTRACE_FLOOR_KEY, pathtraceFloorPlan, pathtraceWindowLight, shouldHideForPathtrace,
} from '@/src/core/render/pathtrace'
import type { PathtraceNode } from '@/src/core/render/pathtrace'

/** Жиһаз тобының аты — AR экспорты да осыны қолданады (`components/Scene.tsx`). */
export const FURNITURE_GROUP = 'ar-furniture'

function materialTypesOf(object: Object3D): string[] {
  const material = (object as Object3D & { material?: Material | Material[] }).material
  if (!material) return []
  const list = Array.isArray(material) ? material : [material]
  const types: string[] = []
  for (const item of list) {
    types.push(item.type)
    // LineMaterial сияқты тұқымдастардың `type`-ы басқа, сондықтан базалық жалауларды да қосамыз.
    const flags = item as Material & { isShaderMaterial?: boolean; isShadowMaterial?: boolean }
    if (flags.isShaderMaterial) types.push('ShaderMaterial')
    if (flags.isShadowMaterial) types.push('ShadowMaterial')
  }
  return types
}

/** three объектін таза логика түсінетін құрылымдық түрге айналдыру. */
export function toPathtraceNode(object: Object3D): PathtraceNode {
  const flags = object as Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean }
  return {
    type: object.type,
    isMesh: flags.isMesh === true,
    isLine: flags.isLine === true,
    isPoints: flags.isPoints === true,
    isSprite: flags.isSprite === true,
    userData: object.userData,
    materialTypes: materialTypesOf(object),
  }
}

/**
 * `InstancedMesh` → әр дана бөлек `Mesh`. Path tracer-дің WebGL ядросы
 * (StaticGeometryGenerator) тек `isMesh` пен `matrixWorld` оқиды, instance
 * матрицаларын білмейді: фурнитура (`FittingMeshes`) бір данаға құлайтын еді.
 * Топ InstancedMesh-тің өз трансформын алады, әр бала — instance матрицасын
 * (дүниелік = топ.matrixWorld × instance), сондықтан орны дәл.
 */
function expandInstanced(source: InstancedMesh): Group {
  const group = new Group()
  group.name = source.name
  group.userData = source.userData
  group.matrixAutoUpdate = false
  group.matrix.copy(source.matrix)
  const single = Array.isArray(source.material) ? null : source.material
  const colour = new Color()
  const matrix = source.instanceMatrix
  for (let i = 0; i < source.count; i += 1) {
    let material: Material | Material[] = source.material
    if (source.instanceColor && single && (single as Material & { color?: Color }).color) {
      // Three рендерінде instanceColor материал түсіне көбейтіледі: дәл солай жасаймыз.
      const own = single.clone() as Material & { color: Color }
      source.getColorAt(i, colour)
      own.color.multiply(colour)
      material = own
    }
    const mesh = new Mesh(source.geometry, material)
    mesh.castShadow = source.castShadow
    mesh.receiveShadow = source.receiveShadow
    mesh.matrixAutoUpdate = false
    mesh.matrix.fromArray(matrix.array, i * 16)
    group.add(mesh)
  }
  return group
}

/**
 * Тірі сахнаның көшірмесі: қызметтік және көрінбейтін түйіндер көшірілмейді
 * (troika Text, Html, тор сияқтыларды көшірудің қажеті жоқ әрі олар `clone`
 * кезінде қауіпті). Геометрия мен материал ортақ — жад көбеймейді.
 */
export function cloneVisible(source: Object3D, target: Object3D, pairs: [Light, Light][] = []): void {
  for (const child of source.children) {
    if (!child.visible || shouldHideForPathtrace(toPathtraceNode(child))) continue
    if ((child as InstancedMesh).isInstancedMesh) {
      const group = expandInstanced(child as InstancedMesh)
      target.add(group)
      cloneVisible(child, group, pairs)
      continue
    }
    const copy = child.clone(false)
    if ((child as Light).isLight) pairs.push([child as Light, copy as Light])
    target.add(copy)
    cloneVisible(child, copy, pairs)
  }
}

/**
 * Directional/spot жарықтың `target`-і тірі сахнада бөлек объект; көшірмеде ол
 * сахнадан тыс қалады да, бағыт нөлге қарап кетеді. Path tracer бағытты
 * `target.matrixWorld`-тен алады — сондықтан тірі target-тің әлемдік орнын көшіреміз.
 */
export function syncLightTargets(pairs: [Light, Light][]): void {
  const world = new Vector3()
  for (const [live, copy] of pairs) {
    const liveTarget = (live as DirectionalLight | SpotLight).target as Object3D | undefined
    const copyTarget = (copy as DirectionalLight | SpotLight).target as Object3D | undefined
    if (!liveTarget || !copyTarget) continue
    liveTarget.updateWorldMatrix(true, false)
    copyTarget.position.copy(liveTarget.getWorldPosition(world))
    copyTarget.updateMatrixWorld(true)
  }
}

export function cloneCamera(live: Camera, width: number, height: number): Camera {
  const camera = live.clone()
  const aspect = width / height
  if ((camera as PerspectiveCamera).isPerspectiveCamera) {
    const perspective = camera as PerspectiveCamera
    perspective.aspect = aspect
    perspective.updateProjectionMatrix()
  } else if ((camera as OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as OrthographicCamera
    const halfHeight = (ortho.top - ortho.bottom) / 2
    ortho.left = -halfHeight * aspect
    ortho.right = halfHeight * aspect
    ortho.updateProjectionMatrix()
  }
  camera.updateMatrixWorld(true)
  return camera
}

export type PathtraceScene = { scene: Scene; camera: Camera; windowLight: RectAreaLight | null; floor: Mesh | null }

/** Рендерер керек емес бөлік: көшірме сахна + камера + терезе жарығы (орта текстурасы кейін қосылады). */
export function buildPathtraceScene(liveScene: Scene, liveCamera: Camera, size: { width: number; height: number }): PathtraceScene {
  const scene = new Scene()
  const pairs: [Light, Light][] = []
  cloneVisible(liveScene, scene, pairs)
  // Классикалық режимде тірі фон `Color` емес (фото қара болды): бейтарап студия түсіне түсеміз.
  scene.background = liveScene.background instanceof Color
    ? liveScene.background.clone()
    : new Color(PATHTRACE_BACKGROUND_FALLBACK)
  scene.updateMatrixWorld(true)
  syncLightTargets(pairs)

  // Терезе жарығы жиһаз габаритінен: фотоға жұмсақ бағытты жарық береді.
  const furniture = scene.getObjectByName(FURNITURE_GROUP) ?? scene
  const box = new Box3().setFromObject(furniture)
  let windowLight: RectAreaLight | null = null
  if (!box.isEmpty()) {
    const spec = pathtraceWindowLight(box)
    windowLight = new RectAreaLight(0xfff6ea, spec.intensity, spec.width, spec.height)
    windowLight.position.set(spec.position.x, spec.position.y, spec.position.z)
    windowLight.lookAt(spec.target.x, spec.target.y, spec.target.z)
    scene.add(windowLight)
    windowLight.updateMatrixWorld(true)
  }

  // Еден: нақты бөлме еденінде жалау болса қосымша салмаймыз (z-fighting). Классикалық
  // сызбада бөлме тек тор (оны жасырамыз), сондықтан жиһаз ауада қалқып, көлеңкесіз болар еді.
  let hasRealFloor = false
  scene.traverse((object) => { if (object.userData[PATHTRACE_FLOOR_KEY] === true) hasRealFloor = true })
  const plan = pathtraceFloorPlan({ hasRealFloor, box })
  let floor: Mesh | null = null
  if (plan) {
    floor = new Mesh(new PlaneGeometry(plan.size, plan.size),
      new MeshStandardMaterial({ color: plan.color, roughness: plan.roughness, metalness: plan.metalness }))
    floor.rotation.x = -Math.PI / 2
    floor.position.set(plan.centre.x, plan.y, plan.centre.z)
    floor.receiveShadow = true
    scene.add(floor)
    floor.updateMatrixWorld(true)
  }
  return { scene, camera: cloneCamera(liveCamera, size.width, size.height), windowLight, floor }
}
