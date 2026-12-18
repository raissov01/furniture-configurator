'use client'

/**
 * «Фото (дәл, тегін)»: браузердегі физикалық рендер (path tracing).
 *
 * Бұл — НАҚТЫ модель: геометрия мен түс дәл (ИИ-рендерден айырмасы).
 * Іске қосу ТЕК батырма басқанда: бұл ноутбуктің GPU-сын қыздырады.
 * Терезе жабылса немесе компонент жойылса, жүріп жатқан рендер тоқтайды.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t as tr, tf } from '@/lib/i18n'
import { Button, Field } from '@/components/ui'
import { useConfigurator } from '@/store/configurator'
import { detectPathtraceSupport, isPathtraceAbort, startPathtrace } from '@/lib/pathtracer'
import {
  PATHTRACE_QUALITIES, clampPathtraceSamples, pathtraceCleanState, pathtraceProgress,
} from '@/src/core/render/pathtrace'
import type { PathtraceSupport, PathtraceViewState } from '@/src/core/render/pathtrace'

type Photo = { id: number; url: string; blob: Blob; samples: number; stopped: boolean }

/** Сессия тізімінің ұзындығы: әр сурет GPU емес, бірақ RAM-да тұрады (8 ГБ). */
const MAX_SESSION_PHOTOS = 12

const QUALITY_LABEL: Record<(typeof PATHTRACE_QUALITIES)[number]['id'], string> = {
  draft: 'Черновик', good: 'Хорошее', best: 'Лучшее',
}

function nextFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const tick = (left: number) => { if (left <= 0) resolve(); else requestAnimationFrame(() => tick(left - 1)) }
    tick(count)
  })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Не получилось'))
    reader.onerror = () => reject(new Error('Не получилось'))
    reader.readAsDataURL(blob)
  })
}

function readViewState(): PathtraceViewState {
  const s = useConfigurator.getState()
  return { xray: s.xray, viewMode: s.viewMode, showDrilling: s.showDrilling, selected: s.selected, showDimensions: s.showDimensions }
}

function writeViewState(view: PathtraceViewState): void {
  const s = useConfigurator.getState()
  s.setXray(view.xray)
  s.setViewMode(view.viewMode)
  s.setShowDrilling(view.showDrilling)
  s.setSelected(view.selected)
  s.setShowDimensions(view.showDimensions)
}

export function PathtracePanel({ onUseAi, onRefine, refineDisabled = false }: {
  /** «Перейти к ИИ-рендеру»: құрылғы фотоны қолдамаса. */
  onUseAi: () => void
  /** «Доработать ИИ»: дайын PNG (data URL) ИИ-ге жіберіледі. */
  onRefine: (dataUrl: string) => void
  /** ИИ-сұрау жүріп жатса «Доработать ИИ» өшеді (қайта төлемеу үшін). */
  refineDisabled?: boolean
}) {
  const [support, setSupport] = useState<PathtraceSupport | null>(null)
  const [mobile, setMobile] = useState(false)
  const [qualityId, setQualityId] = useState<(typeof PATHTRACE_QUALITIES)[number]['id']>('draft')
  const [status, setStatus] = useState<'idle' | 'preparing' | 'running'>('idle')
  const [samples, setSamples] = useState(0)
  const [target, setTarget] = useState(0)
  const [runId, setRunId] = useState(0)
  const [photos, setPhotos] = useState<Photo[]>([])
  const [currentId, setCurrentId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const urlsRef = useRef<string[]>([])
  const nextId = useRef(1)
  const mountedRef = useRef(true)

  // Құрылғы тексеруі тек клиентте (SSR-да canvas жоқ).
  useEffect(() => {
    const result = detectPathtraceSupport()
    setSupport(result)
    setMobile(result.ok && result.maxSamples < 1024)
  }, [])

  // Жойылғанда: рендерді тоқтату және барлық object URL-ды босату.
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => () => {
    abortRef.current?.abort()
    for (const url of urlsRef.current) URL.revokeObjectURL(url)
    urlsRef.current = []
  }, [])

  const supportOk = support?.ok ? support : null
  const busy = status !== 'idle'
  const current = useMemo(() => photos.find((photo) => photo.id === currentId) ?? null, [photos, currentId])

  const start = useCallback(async () => {
    if (!supportOk || busy) return
    const context = useConfigurator.getState().liveRenderContext
    if (!context) { setError(tr('Сцена ещё не готова')); return }
    const quality = PATHTRACE_QUALITIES.find((item) => item.id === qualityId) ?? PATHTRACE_QUALITIES[0]
    const targetSamples = clampPathtraceSamples(quality.samples, supportOk)

    setError(null)
    setSamples(0)
    setTarget(targetSamples)
    setCurrentId(null)
    setStatus('preparing')
    setRunId((value) => value + 1) // жаңа canvas: ескі WebGL контексті жоғалған болады
    const controller = new AbortController()
    abortRef.current = controller

    // Бастапқы күй `prepare` ішінде (кезек келгенде) алынады: алдыңғы жүріс әлі тазалап
    // тұрса, оның тазаланған күйін «бастапқы» деп алып қоймау үшін.
    let restore: PathtraceViewState | null = null
    const restoreView = () => { if (restore) { const view = restore; restore = null; writeViewState(view) } }
    try {
      await nextFrames(2) // жаңа canvas DOM-ға түссін
      const canvas = canvasRef.current
      if (!canvas) throw new Error(tr('Не получилось'))
      const result = await startPathtrace({
        context, canvas, targetSamples, support: supportOk, signal: controller.signal,
        prepare: async () => {
          const snapshot = pathtraceCleanState(readViewState())
          restore = snapshot.restore
          writeViewState(snapshot.clean)
          context.invalidate()
          await nextFrames(2) // React өзгерісті коммиттесін, сосын сахна көшіріледі
        },
        onBaked: restoreView,
        onProgress: (done) => { if (mountedRef.current) { setStatus('running'); setSamples(done) } },
      })
      // Терезе жабылған: cleanup өтіп кетті, object URL жасасақ — ол ешқашан босатылмайды.
      if (!mountedRef.current) return
      const url = URL.createObjectURL(result.blob)
      urlsRef.current.push(url)
      const photo: Photo = { id: nextId.current++, url, blob: result.blob, samples: result.samples, stopped: result.stopped }
      setPhotos((list) => {
        const kept = [photo, ...list]
        for (const dropped of kept.slice(MAX_SESSION_PHOTOS)) {
          URL.revokeObjectURL(dropped.url)
          urlsRef.current = urlsRef.current.filter((item) => item !== dropped.url)
        }
        return kept.slice(0, MAX_SESSION_PHOTOS)
      })
      setCurrentId(photo.id)
    } catch (cause) {
      // Тоқтату — қате емес; қалғаны пайдаланушыға көрсетіледі.
      if (!isPathtraceAbort(cause) && mountedRef.current) setError(cause instanceof Error ? cause.message : tr('Не удалось сделать фото'))
    } finally {
      restoreView()
      if (mountedRef.current) {
        abortRef.current = null
        setStatus('idle')
      }
    }
  }, [supportOk, busy, qualityId])

  const stop = () => abortRef.current?.abort()

  const refine = async () => {
    if (!current) return
    try {
      onRefine(await blobToDataUrl(current.blob))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : tr('Не получилось'))
    }
  }

  if (support && !support.ok) {
    return <div>
      <p className="mb-3 text-xs text-red-700 dark:text-red-400" role="alert">
        {support.reason === 'noWebgl2'
          ? tr('Это устройство не поддерживает WebGL2: фото недоступно.')
          : tr('Это устройство не поддерживает float-текстуры: фото недоступно.')}
      </p>
      <Button active onClick={onUseAi}>{tr('Перейти к ИИ-рендеру')}</Button>
    </div>
  }

  const percent = pathtraceProgress(samples, target)

  return (
    <div>
      <p className="mb-3 text-[11px] leading-snug text-neutral-700 dark:text-neutral-300">
        {tr('Фото строится по настоящей модели: геометрия и цвета точные, в отличие от ИИ-рендера. Больше сэмплов — меньше шума, но дольше и сильнее нагружает компьютер.')}
      </p>
      {mobile ? <p className="mb-3 text-[11px] text-amber-900 dark:text-amber-400">
        {tr('На телефоне качество снижено: меньше сэмплов и разрешение.')}
      </p> : null}

      <Field label={tr('Качество фото')}>
        <div className="flex flex-wrap gap-1" role="group" aria-label={tr('Качество фото')}>
          {PATHTRACE_QUALITIES.map((item) => {
            const allowed = !supportOk || item.samples <= supportOk.maxSamples
            return <Button key={item.id} active={qualityId === item.id} ariaPressed={qualityId === item.id}
              disabled={busy || !allowed} onClick={() => setQualityId(item.id)}>
              {tr(QUALITY_LABEL[item.id])} · {item.samples}
            </Button>
          })}
        </div>
      </Field>

      <div className="mt-3 flex items-center gap-2">
        {busy
          ? <Button onClick={stop}>{tr('Остановить')}</Button>
          : <Button active disabled={!supportOk} onClick={() => void start()}>{tr('Сделать фото')}</Button>}
        {current && !busy ? <>
          <a className="rounded-md border border-neutral-300 px-2.5 py-1.5 text-xs font-medium dark:border-neutral-700"
            href={current.url} download="photo.png">{tr('Скачать PNG')}</a>
          <Button disabled={refineDisabled} onClick={() => void refine()}>{tr('Доработать ИИ')}</Button>
        </> : null}
      </div>

      {busy ? <div className="mt-3" role="status">
        <progress className="h-2 w-full" max={100} value={percent} aria-label={tr('Прогресс фото')} />
        <p className="mt-1 text-xs tabular-nums">
          {status === 'preparing' && samples === 0
            ? tr('Подготовка сцены…')
            : tf('Сэмплов {done} из {total} · {percent}%', { done: samples, total: target, percent })}
        </p>
      </div> : null}

      {error ? <p className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p> : null}

      {/* Жүріп жатқанда — прогрессивті canvas; біткен соң — дайын сурет. */}
      {busy ? <canvas key={runId} ref={canvasRef} data-testid="pathtrace-canvas"
        className="mt-3 w-full rounded-lg border border-neutral-300 dark:border-neutral-700" /> : null}
      {!busy && current ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img src={current.url} alt={tr('Фото')} className="mt-3 w-full rounded-lg border border-neutral-300 dark:border-neutral-700" />
      ) : null}
      {!busy && current?.stopped ? <p className="mt-1 text-[11px]">{tf('Остановлено на {n} сэмплах', { n: current.samples })}</p> : null}

      {photos.length > 0 ? <div className="mt-4 border-t border-neutral-300 pt-3 dark:border-neutral-700">
        <h3 className="mb-2 text-xs font-semibold">{tr('Фото этой сессии')}</h3>
        <div className="grid grid-cols-3 gap-2">
          {photos.map((photo) => <button type="button" key={photo.id} disabled={busy}
            onClick={() => setCurrentId(photo.id)}
            className={'border p-1 text-left text-[10px] ' + (photo.id === currentId
              ? 'border-neutral-900 dark:border-neutral-100' : 'border-neutral-300 dark:border-neutral-700')}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={photo.url} alt={tr('Фото')} className="mb-1 aspect-square w-full object-cover" />
            {tf('Сэмплов: {n}', { n: photo.samples })}
          </button>)}
        </div>
      </div> : null}
    </div>
  )
}
