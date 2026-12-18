/**
 * Браузердегі физикалық «Фото» рендері (path tracing, GPU, тегін).
 *
 * Тек клиентте жұмыс істейді. `three-gpu-pathtracer` ТЕК `await import()`
 * арқылы жүктеледі: кітапхана үлкен, оны негізгі бундлға қоспаймыз.
 *
 * Тірі R3F сахнасына ТИМЕЙМІЗ: R3F `demand` кадр режимінде, оның рендерері
 * мен біздің рендерер бір-біріне кедергі болады. Сондықтан панельдің өз
 * canvas-ында БӨЛЕК WebGLRenderer ашып, тірі сахнаның көшірмесін сурейміз.
 */

import {
  Box3, Color, DirectionalLight, Light, NeutralToneMapping, Object3D, OrthographicCamera, PerspectiveCamera,
  RectAreaLight, Scene, SRGBColorSpace, SpotLight, Vector3, WebGLRenderer,
} from 'three'
import type { Camera, Material } from 'three'
import type { PanoramaContext } from '@/lib/panorama'
import {
  pathtraceOutputSize, pathtraceSupport, pathtraceWindowLight, shouldHideForPathtrace,
} from '@/src/core/render/pathtrace'
import type { PathtraceCaps, PathtraceNode, PathtraceSupport } from '@/src/core/render/pathtrace'

/** Жиһаз тобының аты — AR экспорты да осыны қолданады (`components/Scene.tsx`). */
const FURNITURE_GROUP = 'ar-furniture'

/** Сәуленің ең көп шағылысу саны: 5 — мебельге жеткілікті, одан көбі уақытты жейді. */
const BOUNCES = 5
/** Кескін 2×2 тайлға бөлінеді: әр кадр GPU-ны аз ұстайды, бет қатып қалмайды. */
const TILES = 2

/** Орта (equirect) градиенті: үстінде жұмсақ ақ, төменде жылы сұр еден шағылысуы. */
const ENV_TOP_COLOR = 0xffffff
const ENV_BOTTOM_COLOR = 0x8a8580
const ENV_RESOLUTION = 256
const ENV_INTENSITY = 1

export type PathtraceResult = { blob: Blob; samples: number; stopped: boolean }

export type StartPathtraceOptions = {
  context: PanoramaContext
  canvas: HTMLCanvasElement
  targetSamples: number
  support: Extract<PathtraceSupport, { ok: true }>
  onProgress: (samples: number) => void
  signal: AbortSignal
  /** Сахна көшірмесінен БҰРЫН: UI қызметтік көріністі өшіріп, React-ты коммиттейді. */
  prepare?: () => Promise<void>
  /** Сахна BVH-ға пісірілгеннен кейін (немесе қатеде): UI көріністі қайтарады. */
  onBaked?: () => void
}

/** Құрылғы мүмкіндігін тексеру: бір реттік canvas, соңында контекст босатылады. */
export function detectPathtraceCaps(): PathtraceCaps {
  const probe = document.createElement('canvas')
  const gl = probe.getContext('webgl2')
  const mobile = window.matchMedia('(pointer: coarse)').matches || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)
  if (!gl) return { webgl2: false, colorBufferFloat: false, mobile }
  const colorBufferFloat = gl.getExtension('EXT_color_buffer_float') !== null
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  return { webgl2: true, colorBufferFloat, mobile }
}

/** Ыңғайлы қысқа жол: құрылғы мүмкіндігінен қолдау шешімі. */
export function detectPathtraceSupport(): PathtraceSupport {
  return pathtraceSupport(detectPathtraceCaps())
}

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
 * Тірі сахнаның көшірмесі: қызметтік және көрінбейтін объектілер көшірілмейді
 * (troika Text, Html, тор сияқтыларды көшірудің қажеті жоқ әрі олар
 * `clone` кезінде қауіпті). Геометрия мен материал ортақ — жад көбеймейді.
 * Тірі сахна ӨЗГЕРМЕЙДІ.
 */
function cloneVisible(source: Object3D, target: Object3D, pairs: [Light, Light][]): void {
  for (const child of source.children) {
    if (!child.visible || shouldHideForPathtrace(toPathtraceNode(child))) continue
    const copy = child.clone(false)
    if ((child as Light).isLight) pairs.push([child as Light, copy as Light])
    target.add(copy)
    cloneVisible(child, copy, pairs)
  }
}

/**
 * Directional/spot жарықтың `target`-і тірі сахнада бөлек объект; `clone`
 * оны сахнадан тыс көшірмеге айналдырады да, бағыт нөлге қарап кетеді.
 * Path tracer бағытты `target.matrixWorld`-тен алады — сондықтан тірі
 * target-тің әлемдік орнын көшіреміз.
 */
function syncLightTargets(pairs: [Light, Light][]): void {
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

function cloneCamera(live: Camera, width: number, height: number): Camera {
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

function abortError(): Error {
  return new DOMException('Фото тоқтатылды', 'AbortError')
}

export function isPathtraceAbort(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError'
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Суретті PNG-ге айналдыру мүмкін болмады'))), 'image/png')
  })
}

export async function startPathtrace(options: StartPathtraceOptions): Promise<PathtraceResult> {
  const { context, canvas, targetSamples, support, onProgress, signal } = options
  if (signal.aborted) throw abortError()

  await options.prepare?.()
  if (signal.aborted) throw abortError()

  // Кітапхана тек осы жерде жүктеледі.
  const { WebGLPathTracer, GradientEquirectTexture } = await import('three-gpu-pathtracer')
  if (signal.aborted) throw abortError()

  const live = context.renderer.domElement
  const size = pathtraceOutputSize(live.clientWidth || live.width, live.clientHeight || live.height, support.maxWidth)

  // preserveDrawingBuffer: соңында canvas-тан PNG алу үшін.
  const renderer = new WebGLRenderer({ canvas, preserveDrawingBuffer: true, antialias: false })
  renderer.setPixelRatio(1)
  renderer.setSize(size.width, size.height, false)
  // Тірі көріністегідей (Scene.tsx): ақ ЛДСП ақ болып қалады.
  renderer.toneMapping = NeutralToneMapping
  renderer.outputColorSpace = SRGBColorSpace

  const scene = new Scene()
  const environment = new GradientEquirectTexture(ENV_RESOLUTION)
  const pathTracer = new WebGLPathTracer(renderer)
  let windowLight: RectAreaLight | null = null
  let baked = false
  const markBaked = () => { if (!baked) { baked = true; options.onBaked?.() } }

  try {
    const pairs: [Light, Light][] = []
    cloneVisible(context.scene, scene, pairs)
    if (context.scene.background instanceof Color) scene.background = context.scene.background.clone()

    environment.topColor.set(ENV_TOP_COLOR)
    environment.bottomColor.set(ENV_BOTTOM_COLOR)
    environment.update()
    scene.environment = environment
    scene.environmentIntensity = ENV_INTENSITY

    scene.updateMatrixWorld(true)
    syncLightTargets(pairs)

    // Терезе жарығы жиһаз габаритінен: фотоға жұмсақ бағытты жарық береді.
    const furniture = scene.getObjectByName(FURNITURE_GROUP) ?? scene
    const box = new Box3().setFromObject(furniture)
    if (!box.isEmpty()) {
      const spec = pathtraceWindowLight(box)
      windowLight = new RectAreaLight(0xfff6ea, spec.intensity, spec.width, spec.height)
      windowLight.position.set(spec.position.x, spec.position.y, spec.position.z)
      windowLight.lookAt(spec.target.x, spec.target.y, spec.target.z)
      scene.add(windowLight)
      windowLight.updateMatrixWorld(true)
    }

    const camera = cloneCamera(context.camera, size.width, size.height)

    pathTracer.renderDelay = 0
    pathTracer.fadeDuration = 0
    pathTracer.minSamples = 1
    pathTracer.bounces = BOUNCES
    pathTracer.tiles.set(TILES, TILES)
    pathTracer.renderScale = support.renderScale
    // Алғашқы үлгілер дайын болғанша растр көрінісін салмаймыз: бос canvas таза.
    pathTracer.rasterizeScene = false

    await pathTracer.setSceneAsync(scene, camera)
    markBaked()
    if (signal.aborted) throw abortError()

    // Сахна пісірілді: енді тірі сахнаны қайтадан тексермейміз.
    return await new Promise<PathtraceResult>((resolve, reject) => {
      let frame = 0
      let done = false
      const finish = (stopped: boolean) => {
        if (done) return
        done = true
        cancelAnimationFrame(frame)
        const samples = Math.floor(pathTracer.samples)
        if (stopped && samples < 1) { reject(abortError()); return }
        canvasToBlob(canvas).then((blob) => resolve({ blob, samples, stopped }), reject)
      }
      const step = () => {
        if (done) return
        try {
          pathTracer.renderSample()
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error(String(cause)))
          return
        }
        onProgress(Math.floor(pathTracer.samples))
        if (pathTracer.samples >= targetSamples) { finish(false); return }
        frame = requestAnimationFrame(step)
      }
      frame = requestAnimationFrame(step)
      // Тоқтату: rAF-ты күтпей, қазіргі жинақталған кескінді бірден аламыз.
      signal.addEventListener('abort', () => finish(true), { once: true })
    })
  } finally {
    markBaked()
    windowLight?.dispose()
    environment.dispose()
    pathTracer.dispose()
    renderer.dispose()
    // Бұл рендерер біздікі (тірі R3F-ке қатысы жоқ), сондықтан GPU контекстін босатамыз.
    renderer.forceContextLoss()
    scene.clear()
  }
}

