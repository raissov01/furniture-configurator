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

import { Color, NeutralToneMapping, SRGBColorSpace, WebGLRenderer } from 'three'
import type { Material, Mesh, RectAreaLight, Scene } from 'three'
import type { PanoramaContext } from '@/lib/panorama'
import { pathtraceOutputSize, pathtraceSupport } from '@/src/core/render/pathtrace'
import type { PathtraceCaps, PathtraceSupport } from '@/src/core/render/pathtrace'
import { buildPathtraceScene } from '@/lib/pathtraceScene'

/** Сәуленің ең көп шағылысу саны: 5 — мебельге жеткілікті, одан көбі уақытты жейді. */
const BOUNCES = 5
/** Кескін 2×2 тайлға бөлінеді: әр кадр GPU-ны аз ұстайды, бет қатып қалмайды. */
const TILES = 2

/** Орта (equirect) градиенті: үстінде жұмсақ ақ, төменде жылы сұр еден шағылысуы. */
const ENV_TOP_COLOR = 0xffffff
const ENV_BOTTOM_COLOR = 0x8a8580
const ENV_RESOLUTION = 256
const BACKDROP_RESOLUTION = 16 // бір түсті фон: үлкен текстура керек емес
const ENV_INTENSITY = 0.8 // 1 болғанда ақ беттер жалпақ жанып кетті: көлеңке бөлігі қалсын деп азайтылды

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

let previousRun: Promise<unknown> = Promise.resolve()

/**
 * Жүрістер КЕЗЕКПЕН: жаңа жүріс алдыңғысы (оның көріністі қайтаруы да) толық
 * біткенше күтеді. Әйтпесе терезені жауып-ашып қайта бастағанда екінші жүріс
 * АЛДЫҢҒЫНЫҢ тазалаған күйін «бастапқы» деп түсіріп алып, нағыз күй жоғалар еді.
 */
export function startPathtrace(options: StartPathtraceOptions): Promise<PathtraceResult> {
  const run = previousRun.then(() => runPathtrace(options), () => runPathtrace(options))
  previousRun = run
  return run
}

async function runPathtrace(options: StartPathtraceOptions): Promise<PathtraceResult> {
  const { context, canvas, targetSamples, support, onProgress, signal } = options
  if (signal.aborted) throw abortError()

  // Кітапхана көріністі тазалауға ДЕЙІН жүктеледі: баяу чанк таңдау мен өлшемді жасырып қоймасын.
  const { WebGLPathTracer, GradientEquirectTexture } = await import('three-gpu-pathtracer')
  if (signal.aborted) throw abortError()

  await options.prepare?.()
  if (signal.aborted) throw abortError()

  const live = context.renderer.domElement
  const size = pathtraceOutputSize(live.clientWidth || live.width, live.clientHeight || live.height, support.maxWidth)

  let renderer: WebGLRenderer | null = null
  let environment: InstanceType<typeof GradientEquirectTexture> | null = null
  let backdrop: InstanceType<typeof GradientEquirectTexture> | null = null
  let pathTracer: InstanceType<typeof WebGLPathTracer> | null = null
  let windowLight: RectAreaLight | null = null
  let floor: Mesh | null = null
  let scene: Scene | null = null
  let baked = false
  const markBaked = () => { if (!baked) { baked = true; options.onBaked?.() } }

  try {
    // preserveDrawingBuffer: соңында canvas-тан PNG алу үшін.
    renderer = new WebGLRenderer({ canvas, preserveDrawingBuffer: true, antialias: false })
    renderer.setPixelRatio(1)
    renderer.setSize(size.width, size.height, false)
    // Тірі көріністегідей (Scene.tsx): ақ ЛДСП ақ болып қалады.
    renderer.toneMapping = NeutralToneMapping
    renderer.outputColorSpace = SRGBColorSpace

    environment = new GradientEquirectTexture(ENV_RESOLUTION)
    pathTracer = new WebGLPathTracer(renderer)

    const built = buildPathtraceScene(context.scene, context.camera, size)
    scene = built.scene
    windowLight = built.windowLight
    floor = built.floor

    environment.topColor.set(ENV_TOP_COLOR)
    environment.bottomColor.set(ENV_BOTTOM_COLOR)
    environment.update()
    scene.environment = environment
    scene.environmentIntensity = ENV_INTENSITY

    /*
     * ФОНДЫ ӨЗІМІЗ ТЕКСТУРА ҚЫЛЫП БЕРЕМІЗ. Кітапхана `scene.background` Color болса,
     * ішкі `GradientEquirectTexture`-ті түс ӨЗГЕРГЕНДЕ ғана жаңартады, ал оның
     * әдепкі `topColor`-ы ақ. Тірі фон дәл `#ffffff` болғанда (классикалық режим)
     * текстура ешқашан толтырылмай, фото фоны ҚАРА шықты (18.12, Chrome-да көрілді).
     * Өз текстурамызда `update()`-ті әрқашан шақырамыз.
     */
    if (scene.background instanceof Color) {
      backdrop = new GradientEquirectTexture(BACKDROP_RESOLUTION)
      backdrop.topColor.copy(scene.background)
      backdrop.bottomColor.copy(scene.background)
      backdrop.update()
      scene.background = backdrop
    }

    pathTracer.renderDelay = 0
    pathTracer.fadeDuration = 0
    pathTracer.minSamples = 1
    pathTracer.bounces = BOUNCES
    pathTracer.tiles.set(TILES, TILES)
    pathTracer.renderScale = support.renderScale
    // Алғашқы үлгілерге дейін растр көрінісін салмаймыз: бос canvas таза.
    pathTracer.rasterizeScene = false

    // `setSceneAsync` BVH-worker талап етеді; жай `setScene` синхронды. Алдымен бір кадр
    // береміз, сонда UI «Подготовка сцены…» көрсетіп үлгереді (пісіру басты ағынды ұстайды).
    await nextFrame()
    if (signal.aborted) throw abortError()
    pathTracer.setScene(scene, built.camera)
    markBaked()
    if (signal.aborted) throw abortError()

    const tracer = pathTracer
    const target = canvas
    return await new Promise<PathtraceResult>((resolve, reject) => {
      let frame = 0
      let done = false
      const finish = (stopped: boolean) => {
        if (done) return
        done = true
        cancelAnimationFrame(frame)
        const samples = Math.floor(tracer.samples)
        if (stopped && samples < 1) { reject(abortError()); return }
        canvasToBlob(target).then((blob) => resolve({ blob, samples, stopped }), reject)
      }
      const step = () => {
        if (done) return
        try {
          tracer.renderSample()
        } catch (cause) {
          // Қатеден кейін кейінгі abort canvasToBlob-ты қайта іске қоспасын.
          done = true
          reject(cause instanceof Error ? cause : new Error(String(cause)))
          return
        }
        onProgress(Math.floor(tracer.samples))
        if (tracer.samples >= targetSamples) { finish(false); return }
        frame = requestAnimationFrame(step)
      }
      frame = requestAnimationFrame(step)
      // Тоқтату: rAF-ты күтпей, қазіргі жинақталған кескінді бірден аламыз.
      signal.addEventListener('abort', () => finish(true), { once: true })
    })
  } finally {
    markBaked()
    windowLight?.dispose()
    floor?.geometry.dispose()
    ;(floor?.material as Material | undefined)?.dispose()
    environment?.dispose()
    backdrop?.dispose()
    pathTracer?.dispose()
    renderer?.dispose()
    // Бұл рендерер біздікі (тірі R3F-ке қатысы жоқ), сондықтан GPU контекстін босатамыз.
    renderer?.forceContextLoss()
    scene?.clear()
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}
