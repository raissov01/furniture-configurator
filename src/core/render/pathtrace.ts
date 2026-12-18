/**
 * Браузердегі физикалық «Фото» рендері (path tracing): таза логика.
 *
 * Бұл файл three-ті ИМПОРТТАМАЙДЫ (CLAUDE.md §3): three объектілері осында
 * құрылымдық типтермен (structural) ғана келеді. Нақты WebGL жұмысы
 * `lib/pathtracer.ts`-те.
 */

/**
 * userData жалауы: объект «қызметтік» (тор, көлеңке жазықтығы, силуэт,
 * белгілер…) және фотоға ТҮСПЕУІ керек. Path tracer сахнаны тек `isMesh`
 * бойынша жинайды, сондықтан қызметтік меш фотода нағыз зат болып
 * шығып қалар еді.
 */
export const PATHTRACE_HIDE_KEY = 'pathtraceHide'

/** Дайын `userData` мәні: JSX-те әр рендерде жаңа объект жасамау үшін ортақ тұрақты. */
export const PATHTRACE_HIDE_USERDATA: Readonly<Record<string, unknown>> = Object.freeze({ [PATHTRACE_HIDE_KEY]: true })

/**
 * Сапа деңгейлері: үлгі (sample) саны. Әр үлгі — пиксельге бір кездейсоқ
 * сәуле; саны көбейген сайын шу азаяды, бірақ уақыт сызықты өседі.
 */
export const PATHTRACE_QUALITIES = [
  { id: 'draft', samples: 256 },
  { id: 'good', samples: 512 },
  { id: 'best', samples: 1024 },
] as const

export type PathtraceQuality = (typeof PATHTRACE_QUALITIES)[number]

/** three объектінің құрылымдық көрінісі: тек шешімге керек өрістер. */
export type PathtraceNode = {
  type: string
  isMesh?: boolean
  isLine?: boolean
  isPoints?: boolean
  isSprite?: boolean
  userData: Record<string, unknown>
  /** Материал түрлері (`ShaderMaterial` тұқымдастары үшін базалық атау да қосылады). */
  materialTypes: string[]
}

/** Сызық/нүкте/спрайт — path tracer оларды көрмейді, бірақ түсінбей тастамасын деп жасырамыз. */
const NON_SURFACE_TYPES = new Set(['Line', 'LineSegments', 'LineLoop', 'Points', 'Sprite'])

/**
 * Бұл материалдар шын бет емес: ShadowMaterial — көлеңке ұстағыш жазықтық
 * (фотода ақ тақта болып қалар еді), ShaderMaterial/RawShaderMaterial —
 * drei Grid сияқты арнайы шейдер (path tracer шейдерді орындай алмайды,
 * тұтас қара/ақ бет шығарады).
 */
const SERVICE_MATERIAL_TYPES = new Set(['ShadowMaterial', 'ShaderMaterial', 'RawShaderMaterial'])

/**
 * Фото сахнасында объектіні жасыру керек пе. Айқын жалауға қосымша
 * «қауіпсіздік торы»: біреу жаңа қызметтік объектіні белгілеуді ұмытса да,
 * ол фотоны бүлдірмейді.
 */
export function shouldHideForPathtrace(node: PathtraceNode): boolean {
  if (node.userData[PATHTRACE_HIDE_KEY] === true) return true
  if (node.isLine || node.isPoints || node.isSprite || NON_SURFACE_TYPES.has(node.type)) return true
  if (node.isMesh && node.materialTypes.some((type) => SERVICE_MATERIAL_TYPES.has(type))) return true
  return false
}

export type PathtraceCaps = { webgl2: boolean; colorBufferFloat: boolean; mobile: boolean }

export type PathtraceSupport =
  | { ok: false; reason: 'noWebgl2' | 'noFloat' }
  | { ok: true; maxSamples: number; renderScale: number; maxWidth: number }

/** Телефонда: жады мен қызу шектеулі, сондықтан үлгі аз, ажыратымдылық төмен. */
const MOBILE_LIMITS = { maxSamples: 256, renderScale: 0.5, maxWidth: 900 } as const
const DESKTOP_LIMITS = { maxSamples: 1024, renderScale: 1, maxWidth: 1600 } as const

/**
 * Құрылғы path tracing-ке жарай ма. WebGL2 керек (BVH мәтіндері), және
 * float-текстураға жазу (`EXT_color_buffer_float`) — онсыз жинақталған
 * кескін сақталмайды.
 */
export function pathtraceSupport(caps: PathtraceCaps): PathtraceSupport {
  if (!caps.webgl2) return { ok: false, reason: 'noWebgl2' }
  if (!caps.colorBufferFloat) return { ok: false, reason: 'noFloat' }
  return { ok: true, ...(caps.mobile ? MOBILE_LIMITS : DESKTOP_LIMITS) }
}

/** Сұралған үлгі санын құрылғы шегіне келтіру (кемі 1, бүтін). */
export function clampPathtraceSamples(requested: number, support: PathtraceSupport): number {
  if (!support.ok) return 0
  const whole = Number.isFinite(requested) ? Math.floor(requested) : 1
  return Math.min(Math.max(whole, 1), support.maxSamples)
}

/** Прогресс пайызы, бүтін 0..100. Мақсат 0/теріс болса — 0 (бөлуден қорғау). */
export function pathtraceProgress(samples: number, target: number): number {
  if (!(target > 0) || !(samples > 0)) return 0
  return Math.min(100, Math.max(0, Math.floor((samples / target) * 100)))
}

/**
 * Шығыс өлшемі: тірі canvas пропорциясы сақталады, ені `maxWidth`-тен
 * аспайды (үлкен экранда 4K path tracing ұзақ әрі жадты жейді). Әрқашан
 * бүтін, ешқашан 0 емес.
 */
export function pathtraceOutputSize(liveWidth: number, liveHeight: number, maxWidth: number): { width: number; height: number } {
  const w = liveWidth > 0 ? liveWidth : 1
  const h = liveHeight > 0 ? liveHeight : 1
  const cap = maxWidth >= 1 ? maxWidth : 1
  const scale = w > cap ? cap / w : 1
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
}

type Vec3 = { x: number; y: number; z: number }
export type PathtraceBox = { min: Vec3; max: Vec3 }

export type PathtraceWindowLight = {
  position: Vec3
  target: Vec3
  width: number
  height: number
  intensity: number
}

/** Терезе жарығы жиһаз габариты диагоналінің осы еселігі қашықтықта тұрады (кемінде төмендегі шек). */
const WINDOW_DISTANCE_FACTOR = 1.4
/** Өте кішкентай жиһазда терезе тым жақын болмасын, метр. */
const WINDOW_MIN_DISTANCE = 1.5
/** Бағыт: сол жақтан (-x), жоғарыдан (+y), алдынан (+z) — сахнадағы негізгі жарықпен үйлесімді (алды = +z). */
const WINDOW_DIRECTION = { x: -0.6, y: 0.55, z: 0.9 } as const
/** Терезе өлшемі диагональге қатысты; биіктігі енінен аласа — кең терезе. */
const WINDOW_WIDTH_FACTOR = 0.9
const WINDOW_HEIGHT_RATIO = 0.7
/**
 * Қарқындылық ауданға және қашықтықтың квадратына қарай масштабталады,
 * сонда жиһаз өлшеміне қарамай жарықтану шамалас: E ~ I·A/d².
 */
const WINDOW_EXPOSURE = 1.4 // 2.2 болғанда ақ ЛДСП фасадтар жанып, жалпақ көрінді: ~36% азайтылды

/**
 * Жиһаз габариты (метр) бойынша жұмсақ «терезе» (тікбұрышты аудандық жарық)
 * параметрлері: сол-алдыңғы-жоғары жақта, жиһаз центріне қараған.
 */
export function pathtraceWindowLight(box: PathtraceBox): PathtraceWindowLight {
  const size = { x: box.max.x - box.min.x, y: box.max.y - box.min.y, z: box.max.z - box.min.z }
  const centre: Vec3 = {
    x: (box.min.x + box.max.x) / 2, y: (box.min.y + box.max.y) / 2, z: (box.min.z + box.max.z) / 2,
  }
  const diagonal = Math.hypot(Math.max(size.x, 0), Math.max(size.y, 0), Math.max(size.z, 0))
  const distance = Math.max(WINDOW_MIN_DISTANCE, diagonal * WINDOW_DISTANCE_FACTOR)
  const dirLength = Math.hypot(WINDOW_DIRECTION.x, WINDOW_DIRECTION.y, WINDOW_DIRECTION.z)
  const position: Vec3 = {
    x: centre.x + (WINDOW_DIRECTION.x / dirLength) * distance,
    y: centre.y + (WINDOW_DIRECTION.y / dirLength) * distance,
    z: centre.z + (WINDOW_DIRECTION.z / dirLength) * distance,
  }
  const width = Math.max(diagonal * WINDOW_WIDTH_FACTOR, 1)
  const height = width * WINDOW_HEIGHT_RATIO
  return { position, target: centre, width, height, intensity: (WINDOW_EXPOSURE * distance * distance) / (width * height) }
}

/** Фото алдында тазартылатын қызметтік көрініс күйлері (store өрістері). */
export type PathtraceViewState = {
  xray: boolean
  viewMode: 'solid' | 'ghost' | 'wire'
  showDrilling: boolean
  selected: string | null
  showDimensions: boolean
}

/**
 * Қызметтік көріністер материал деңгейінде (рентген, сымдық режим,
 * белгіленген деталь түсі), сондықтан объект жалауымен жасырылмайды:
 * оларды store арқылы өшіріп, сахнаны көшіргеннен кейін қайтарамыз.
 */
export function pathtraceCleanState(state: PathtraceViewState): { clean: PathtraceViewState; restore: PathtraceViewState } {
  return {
    clean: { xray: false, viewMode: 'solid', showDrilling: false, selected: null, showDimensions: false },
    restore: { ...state },
  }
}

/**
 * Нақты бөлме едені мешіне қойылатын `userData` жалауы. Еденді «болжап»
 * табудың орнына (аты, өлшемі) айқын белгі: болжам қате болса, не еден
 * екі рет салынады (z-fighting), не мүлде жоқ болып, жиһаз ауада қалқиды.
 */
export const PATHTRACE_FLOOR_KEY = 'pathtraceFloor'
export const PATHTRACE_FLOOR_USERDATA: Readonly<Record<string, unknown>> = Object.freeze({ [PATHTRACE_FLOOR_KEY]: true })

/** Тірі фон `Color` болмаса (классикалық режимде) — бейтарап ашық студия түсі, `--p100-canvas` әдепкісімен бірдей. */
export const PATHTRACE_BACKGROUND_FALLBACK = '#eceae6'

/** Фото-еден: бөлме жоқ болғанда жиһаздың астына төселетін үлкен мат жазықтық. */
const FLOOR_SIZE = 400 // метр: 30 м-де еденнің шеті кадрда көкжиек сызығы болып көрінді (18.12); 400 м-де ол көкжиекке сіңеді
const FLOOR_COLOR = '#d9d4cc' // ашық жылы сұр
const FLOOR_ROUGHNESS = 0.9 // мат: айна сияқты шағылыспасын
const FLOOR_METALNESS = 0

export type PathtraceFloorPlan = {
  /** Еденнің биіктігі = жиһаз габаритінің төменгі шеті, метр. */
  y: number
  centre: { x: number; z: number }
  size: number
  color: string
  roughness: number
  metalness: number
}

/**
 * Фото үшін қосымша еден керек пе. Нақты еден бар болса — `null` (қайта салмаймыз),
 * габарит бос/жарамсыз болса — `null` (қайда қоярымыз белгісіз).
 */
export function pathtraceFloorPlan(input: { hasRealFloor: boolean; box: PathtraceBox }): PathtraceFloorPlan | null {
  if (input.hasRealFloor) return null
  const { min, max } = input.box
  const values = [min.x, min.y, min.z, max.x, max.y, max.z]
  if (!values.every(Number.isFinite) || max.x < min.x || max.y < min.y || max.z < min.z) return null
  return {
    // Сахнада тек ілмелі шкаф болса, габарит ауада басталады: еден бәрібір y=0-де
    // (бөлменің еден деңгейі), сондықтан жиһаздың астынан жоғары көтерілмейді.
    y: Math.min(min.y, 0),
    centre: { x: (min.x + max.x) / 2, z: (min.z + max.z) / 2 },
    size: FLOOR_SIZE,
    color: FLOOR_COLOR,
    roughness: FLOOR_ROUGHNESS,
    metalness: FLOOR_METALNESS,
  }
}
