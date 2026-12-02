'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import BackButton from '@/components/ui/BackButton'
import CustomSelect from '@/components/ui/CustomSelect'
import { formatCurrency } from '@/lib/utils/currency'
import { quickSaveTransactionAction } from '@/lib/transaksi/actions'
import { parseSpokenText } from '@/lib/suara/parseLocal'

interface SuaraClientProps {
  accounts: { id: string; name: string; type: string }[]
  incomeCategories: { id: string; name: string; icon: string | null }[]
  expenseCategories: { id: string; name: string; icon: string | null }[]
}

interface ParseResult {
  type: 'income' | 'expense'
  amount: number
  description: string
  category: string
  confidence: number
}

interface SavedRecord {
  type: 'income' | 'expense'
  amount: number
  description: string
  category: string
  accountName: string
}

type Stage = 'idle' | 'listening' | 'processing' | 'saving' | 'review'

// Container/codec the browser can actually encode. Opus in WebM is the small,
// fast default; Safari only offers MP4/AAC, so both are probed in order.
const AUDIO_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
]

function pickAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return ''
  if (typeof MediaRecorder.isTypeSupported !== 'function') return ''
  return AUDIO_MIME_CANDIDATES.find(type => MediaRecorder.isTypeSupported(type)) ?? ''
}

// Recording limits: hard cap so a forgotten session never keeps the mic open,
// and the quiet window that ends an utterance without tapping stop. The window
// is short on purpose: the clip is uploaded the moment the sentence ends, so
// a pause feels like "done" instead of a wait.
const MAX_RECORD_MS = 20_000
const SILENCE_MS = 650
// Speech trigger (0..1 RMS). The floor catches a quiet phone mic; the floor is
// then raised automatically when the room itself is noisy.
const SPEECH_RMS_FLOOR = 0.012
// A blip (cough, tap) must not end the utterance before any word landed.
const MIN_SPEECH_MS = 200

// Gemini accepts WAV/MP3/AAC/OGG but not the WebM/Opus container Chrome
// records, so each clip is decoded and re-encoded as 16 kHz mono WAV before it
// is uploaded. Recognition then no longer depends on the browser's codec.
const WAV_SAMPLE_RATE = 16_000

function downmixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels
  if (channels <= 1) return buffer.getChannelData(0)
  const length = buffer.length
  const out = new Float32Array(length)
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < length; i++) out[i] += data[i] / channels
  }
  return out
}

// Dead air at the head and tail is useless to the transcription model — it only
// makes the clip longer, and a shorter clip comes back sooner. Returns the
// spoken span (plus a short pad so the first/last syllable is not clipped).
function speechBounds(samples: Float32Array, sampleRate: number) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i])
    if (a > peak) peak = a
  }
  const threshold = Math.max(0.006, peak * 0.03)
  const frame = Math.max(1, Math.round(sampleRate * 0.02))
  let first = -1
  let last = -1
  for (let start = 0; start < samples.length; start += frame) {
    const end = Math.min(samples.length, start + frame)
    let sum = 0
    for (let i = start; i < end; i++) sum += samples[i] * samples[i]
    if (Math.sqrt(sum / (end - start)) > threshold) {
      if (first < 0) first = start
      last = end
    }
  }
  if (first < 0) return null
  const pad = Math.round(sampleRate * 0.15)
  const start = Math.max(0, first - pad)
  const end = Math.min(samples.length, last + pad)
  // Never hand the model a sliver: a bad guess here would cut the sentence.
  if (end - start < sampleRate * 0.4) return null
  return { start, end }
}

function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const headerSize = 44
  const bytes = new ArrayBuffer(headerSize + samples.length * 2)
  const view = new DataView(bytes)
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }

  writeText(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  let offset = headerSize
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }

  return new Blob([view], { type: 'audio/wav' })
}

// If the browser stalls while decoding/rendering (seen on some mobile
// browsers), do not leave the page on "Mengenali suara…" forever: give the
// conversion a deadline and upload the original clip instead.
const CONVERT_TIMEOUT_MS = 8_000

async function convertToWavWithTimeout(blob: Blob): Promise<Blob | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      convertToWav(blob),
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), CONVERT_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function convertToWav(blob: Blob): Promise<Blob | null> {
  const AudioCtxCtor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtxCtor) return null

  let decoded: AudioBuffer | null = null
  try {
    const ctx = new AudioCtxCtor()
    try {
      decoded = await ctx.decodeAudioData(await blob.arrayBuffer())
    } finally {
      void ctx.close().catch(() => {})
    }
  } catch {
    return null
  }
  if (!decoded || decoded.length === 0) return null

  // Keep only the spoken part of the clip.
  const mono = downmixToMono(decoded)
  const bounds = speechBounds(mono, decoded.sampleRate)
  const offset = bounds ? bounds.start / decoded.sampleRate : 0
  const length = bounds
    ? (bounds.end - bounds.start) / decoded.sampleRate
    : decoded.duration
  if (length <= 0) return null

  // Render through an OfflineAudioContext so the browser also resamples to
  // 16 kHz mono; the server never has to guess the clip's format.
  const OfflineCtor =
    window.OfflineAudioContext ??
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext
  if (OfflineCtor) {
    try {
      const frames = Math.max(1, Math.round(length * WAV_SAMPLE_RATE))
      const offline = new OfflineCtor(1, frames, WAV_SAMPLE_RATE)
      const source = offline.createBufferSource()
      source.buffer = decoded
      source.connect(offline.destination)
      source.start(0, offset, length)
      const rendered = await offline.startRendering()
      const spoken = rendered.getChannelData(0)
      if (spoken.length > 0) return encodeWav(spoken, WAV_SAMPLE_RATE)
    } catch {
      // fall through to the raw-rate downmix below
    }
  }

  return encodeWav(
    bounds ? mono.subarray(bounds.start, bounds.end) : mono,
    decoded.sampleRate
  )
}

const AUTOSAVE_KEY = 'suara-autosave'

const todayISO = () => {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export default function SuaraClient({ accounts, incomeCategories, expenseCategories }: SuaraClientProps) {
  const router = useRouter()

  const [micSupported, setMicSupported] = useState(true)
  // Live input level (0..1) driving the equalizer while recording.
  const [level, setLevel] = useState(0)
  const [stage, setStageState] = useState<Stage>('idle')
  // Mirrors `stage` synchronously. The capture callbacks read it, and React
  // state is stale inside them: two fast taps used to both see 'idle' and
  // start two recorders, which is how one utterance became two entries.
  const stageRef = useRef<Stage>('idle')
  const setStage = useCallback((next: Stage | ((prev: Stage) => Stage)) => {
    const value = typeof next === 'function' ? next(stageRef.current) : next
    stageRef.current = value
    setStageState(value)
  }, [])
  const [transcript, setTranscript] = useState('')
  const [voiceError, setVoiceError] = useState<string | null>(null)
  // Technical reason behind `voiceError` (HTTP status / DOMException name).
  const [errorDetail, setErrorDetail] = useState<string | null>(null)

  // Auto-save mode (persisted): parsed result is saved directly, no editing.
  // AUTO-SAVE is the default — the point of the voice flow is capture-and-go;
  // the user can still switch back to review mode and that choice persists.
  const [autoSave, setAutoSave] = useState(true)
  const [lastSaved, setLastSaved] = useState<SavedRecord | null>(null)

  // Manual fallback input
  const [manualText, setManualText] = useState('')

  // Review state (used when auto-save is off or a save fails)
  const [result, setResult] = useState<ParseResult | null>(null)
  const [txType, setTxType] = useState<'income' | 'expense'>('expense')
  const [amount, setAmount] = useState('')
  const [description, setDescription] = useState('')
  const [date, setDate] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const audioCtxRef = useRef<AudioContext | null>(null)
  const levelFrameRef = useRef<number | null>(null)
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Each recording session gets an id so a late stop/callback from a previous
  // session can never submit stale audio into the current one.
  const sessionRef = useRef(0)
  // Session whose clip already went to the transcriber — guards against the
  // browser firing `stop` twice for one recording.
  const submittedRef = useRef(0)

  // Validate support + restore auto-save setting once on mount
  useEffect(() => {
    const w = window as unknown as { MediaRecorder?: typeof MediaRecorder }
    setMicSupported(
      !!w.MediaRecorder && !!navigator.mediaDevices?.getUserMedia && window.isSecureContext
    )
    // Only an explicit '0' keeps review mode; first visit starts in auto-save
    setAutoSave(localStorage.getItem(AUTOSAVE_KEY) !== '0')
  }, [])

  const toggleAutoSave = () => {
    setAutoSave(prev => {
      const next = !prev
      try {
        localStorage.setItem(AUTOSAVE_KEY, next ? '1' : '0')
      } catch { /* storage unavailable — setting lasts for the session */ }
      return next
    })
    setVoiceError(null)
    setErrorDetail(null)
  }

  const categories = txType === 'income' ? incomeCategories : expenseCategories

  // ── Auto-save directly from the parse result (no editing) ──────────────────

  const autoSaveParsed = useCallback(async (parsed: ParseResult) => {
    const list = parsed.type === 'income' ? incomeCategories : expenseCategories
    const catMatch = list.find(
      c => c.name.trim().toLowerCase() === String(parsed.category ?? '').trim().toLowerCase()
    )
    const fallbackCat = list.find(c => c.name.trim().toLowerCase() === 'lainnya') ?? list[0]
    const acct = accounts[0]

    if (accounts.length === 0 || !fallbackCat) {
      // Cannot build a valid record silently — fall back to the review form
      setVoiceError('Rekening atau kategori belum tersedia. Atur dulu, lalu ucapkan lagi.')
      setStage('idle')
      return
    }

    setStage('saving')
    const { error } = await quickSaveTransactionAction({
      type: parsed.type,
      amount: parsed.amount,
      account_id: acct.id,
      category_id: catMatch?.id ?? fallbackCat.id,
      transaction_date: todayISO(),
      description: parsed.description || undefined,
      // A retry of the same capture must land on the row already written.
      dedupe: true,
    })

    if (error) {
      // Save refused — drop into the review form prefilled so nothing is lost
      setResult(parsed)
      setTxType(parsed.type)
      setAmount(String(parsed.amount))
      setDescription(parsed.description ?? '')
      setDate(todayISO())
      setCategoryId(catMatch?.id ?? fallbackCat.id)
      setSaveError(error)
      setStage('review')
      return
    }

    setLastSaved({
      type: parsed.type,
      amount: parsed.amount,
      description: parsed.description,
      category: catMatch?.name ?? fallbackCat.name,
      accountName: acct.name,
    })
    setTranscript('')
    setStage('idle')
  }, [accounts, incomeCategories, expenseCategories, setStage])

  // ── Parse pipeline ─────────────────────────────────────────────────────────

  // Auto-save could not build a record from what was heard (no nominal, or the
  // AI could not parse the sentence). Dead-ending on an error meant the user
  // had to speak again from scratch, so fall back to the form with the spoken
  // text already in it and only the missing bit left to fill.
  const fallbackToReview = useCallback((spoken: string, message: string) => {
    const list = expenseCategories
    setResult({
      type: 'expense',
      amount: 0,
      description: spoken.slice(0, 200),
      category: list[0]?.name ?? '',
      confidence: 0,
    })
    setTxType('expense')
    setAmount('')
    setDescription(spoken.slice(0, 200))
    setDate(todayISO())
    setCategoryId(list[0]?.id ?? '')
    setTranscript(spoken)
    setSaveError(message)
    setStage('review')
  }, [expenseCategories, setStage])

  const showReview = useCallback((parsed: ParseResult) => {
    const list = parsed.type === 'income' ? incomeCategories : expenseCategories
    const catMatch = list.find(
      c => c.name.trim().toLowerCase() === String(parsed.category ?? '').trim().toLowerCase()
    )

    setResult(parsed)
    setTxType(parsed.type)
    setAmount(parsed.amount > 0 ? String(parsed.amount) : '')
    setDescription(parsed.description ?? '')
    setDate(todayISO())
    setCategoryId(catMatch?.id ?? list[0]?.id ?? '')
    setStage('review')
  }, [incomeCategories, expenseCategories, setStage])

  const runParse = useCallback(async (rawText: string) => {
    const text = rawText.trim()
    if (!text) {
      setVoiceError('Kalimat masih kosong. Ucapkan atau ketik dulu.')
      setStage('idle')
      return
    }

    setTranscript(text)
    setVoiceError(null)
    setErrorDetail(null)
    setLastSaved(null)
    setStage('processing')

    // Fast path — deterministic parse in the browser with no network call.
    // Typical phrasing ("beli jajan 20 ribu") resolves in well under 1ms, so
    // the save starts immediately instead of waiting for the AI.
    const local = parseSpokenText(text)
    if (local) {
      if (autoSave) await autoSaveParsed(local)
      else showReview(local)
      return
    }

    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30_000)
      let res: Response
      try {
        res = await fetch('/api/parse-voice', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      // Gateway/platform errors can answer with HTML or an empty body, so
      // parse defensively rather than letting res.json() throw.
      const raw = await res.text()
      let data: Record<string, unknown> = {}
      try {
        data = raw ? JSON.parse(raw) : {}
      } catch {
        data = {}
      }

      const message = typeof data.error === 'string' ? data.error : null
      if (!res.ok || message) {
        const reason =
          message ??
          (res.status === 504 || res.status === 502
            ? 'Server sedang sibuk. Coba lagi sebentar.'
            : 'Gagal membaca kalimat. Coba ucapkan lagi.')
        if (autoSave) fallbackToReview(text, `${reason} Isi nominalnya manual ya.`)
        else {
          setVoiceError(reason)
          setStage('idle')
        }
        return
      }

      const parsed = data as unknown as ParseResult
      if (!Number.isFinite(Number(parsed.amount)) || Number(parsed.amount) <= 0) {
        const reason = 'Nominal tidak terdeteksi. Coba sebutkan nominalnya jelas.'
        if (autoSave) fallbackToReview(text, 'Nominal belum terbaca — tulis nominalnya di sini ya.')
        else {
          setVoiceError(reason)
          setStage('idle')
        }
        return
      }
      parsed.amount = Math.round(Number(parsed.amount))

      if (autoSave) {
        await autoSaveParsed(parsed)
        return
      }

      showReview(parsed)
    } catch (err) {
      setVoiceError(
        err instanceof DOMException && err.name === 'AbortError'
          ? 'Waktu tunggu habis. Periksa koneksi internet lalu coba lagi.'
          : 'Terjadi kesalahan. Coba lagi.'
      )
      setStage('idle')
    }
  }, [autoSave, autoSaveParsed, fallbackToReview, showReview, setStage])

  // ── Microphone capture (real audio) ────────────────────────────────────────
  //
  // The Web Speech API is not dependable: on plenty of Android Chrome builds and
  // in-app browsers `SpeechRecognition` exists but never emits a result, which is
  // why the mic looked dead. Real audio capture through getUserMedia +
  // MediaRecorder works wherever the microphone works at all, and the server
  // transcribes the clip (see /api/transcribe).

  const mountedRef = useRef(true)

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current)
      maxTimerRef.current = null
    }
  }, [])

  // Release the microphone, animation frames and audio graph. Safe twice.
  const releaseAudio = useCallback(() => {
    clearSilenceTimer()
    if (levelFrameRef.current !== null) {
      cancelAnimationFrame(levelFrameRef.current)
      levelFrameRef.current = null
    }
    streamRef.current?.getTracks().forEach(track => {
      try {
        track.stop()
      } catch {
        // already stopped
      }
    })
    streamRef.current = null
    const ctx = audioCtxRef.current
    audioCtxRef.current = null
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {})
    }
    setLevel(0)
  }, [clearSilenceTimer])

  // Upload the clip, read the transcript back, then run the normal
  // parse → auto-save pipeline on it.
  const transcribeAndSave = useCallback(async (blob: Blob, mimeType: string) => {
    if (!mountedRef.current) return
    if (blob.size < 1000) {
      setStage('idle')
      setVoiceError('Tidak ada suara yang terekam. Dekatkan mikrofon lalu bicara lagi.')
      return
    }

    setStage('processing')
    setVoiceError(null)
    setErrorDetail(null)

    try {
      // Upload WAV whenever the browser can decode its own recording. If it
      // cannot, the original container is sent untouched and the route still
      // accepts it — no capture is ever dropped over a format conversion.
      const wav = await convertToWavWithTimeout(blob)
      const ext = mimeType.includes('mp4') || mimeType.includes('aac')
        ? 'm4a'
        : mimeType.includes('ogg')
          ? 'ogg'
          : 'webm'

      const send = async (upload: Blob, filename: string) => {
        const form = new FormData()
        form.append('audio', upload, filename)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 45_000)
        try {
          const response = await fetch('/api/transcribe', {
            method: 'POST',
            body: form,
            signal: controller.signal,
          })
          const text = await response.text()
          let body: Record<string, unknown> = {}
          try {
            body = text ? JSON.parse(text) : {}
          } catch {
            body = {}
          }
          return { res: response, data: body }
        } finally {
          clearTimeout(timer)
        }
      }

      let { res, data } = await send(wav ?? blob, wav ? 'rekaman.wav' : `rekaman.${ext}`)

      // A clip the model could not read is often the re-encoded one (a bad
      // trim, an awkward container). The raw recording is the ground truth, so
      // give it one chance before telling the user their voice was lost.
      if (wav && (res.status === 422 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504)) {
        ;({ res, data } = await send(blob, `rekaman.${ext}`))
      }

      if (!mountedRef.current) return

      if (!res.ok) {
        setVoiceError(
          typeof data.error === 'string'
            ? data.error
            : 'Gagal mengenali suara. Coba lagi atau ketik manual di bawah.'
        )
        setErrorDetail(
          typeof data.detail === 'string' && data.detail
            ? `HTTP ${res.status} · ${data.detail}`
            : `HTTP ${res.status}`
        )
        setStage('idle')
        return
      }

      const text = typeof data.text === 'string' ? data.text.trim() : ''
      if (!text) {
        setVoiceError('Suara tidak terbaca. Coba bicara lebih jelas lalu ulangi.')
        setStage('idle')
        return
      }

      setTranscript(text)
      await runParse(text)
    } catch (err) {
      if (!mountedRef.current) return
      setVoiceError(
        err instanceof DOMException && err.name === 'AbortError'
          ? 'Transkripsi terlalu lama. Periksa koneksi lalu coba lagi.'
          : 'Gagal mengirim rekaman. Periksa koneksi lalu coba lagi.'
      )
      setErrorDetail(err instanceof Error ? `${err.name}: ${err.message}` : String(err))
      setStage('idle')
    }
  }, [runParse, setStage])

  // Stop the recorder; `onstop` assembles the blob and uploads it.
  const stopRecording = useCallback(() => {
    clearSilenceTimer()
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch {
        // already stopping
      }
      return
    }
    // Nothing was recording yet. Cancelling the session also stops a start that
    // is still waiting on the permission prompt from opening the mic later on.
    sessionRef.current += 1
    releaseAudio()
    setStage(prev => (prev === 'listening' ? 'idle' : prev))
  }, [clearSilenceTimer, releaseAudio, setStage])

  // Live input level + silence detection, straight from the mic stream.
  const startLevelMonitor = useCallback((stream: MediaStream, session: number) => {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return

    let ctx: AudioContext
    try {
      ctx = new Ctx()
    } catch {
      return
    }
    audioCtxRef.current = ctx
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})

    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    try {
      ctx.createMediaStreamSource(stream).connect(analyser)
    } catch {
      void ctx.close().catch(() => {})
      audioCtxRef.current = null
      return
    }

    const data = new Uint8Array(analyser.fftSize)
    let spokenAt = 0
    let lastLoudAt = 0
    // Room noise, learned while nobody speaks so the trigger fits the device.
    let noiseFloor = 0.003

    const tick = () => {
      if (sessionRef.current !== session) return

      analyser.getByteTimeDomainData(data)
      let sum = 0
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128
        sum += v * v
      }
      const rms = Math.sqrt(sum / data.length)
      const next = Math.min(1, rms * 6)
      setLevel(prev => (Math.abs(next - prev) < 0.05 ? prev : next))

      const now = performance.now()
      if (rms > Math.max(SPEECH_RMS_FLOOR, noiseFloor * 2.5)) {
        if (!spokenAt) spokenAt = now
        lastLoudAt = now
      } else {
        noiseFloor = Math.min(0.02, noiseFloor * 0.92 + rms * 0.08)
        if (
          spokenAt &&
          now - spokenAt > MIN_SPEECH_MS &&
          now - lastLoudAt > SILENCE_MS
        ) {
          // Speaker paused — send what we have, no tap required.
          stopRecording()
          return
        }
      }

      levelFrameRef.current = requestAnimationFrame(tick)
    }
    levelFrameRef.current = requestAnimationFrame(tick)
  }, [stopRecording])

  // A serverless function pays a cold start on the first call after idle, and
  // that second lands right inside the "Mengenali suara…" wait. Ping the route
  // (it answers 400 before doing any work) the moment the mic is tapped, so the
  // real upload reaches an already-running function.
  const warmTranscribe = useCallback(() => {
    try {
      void fetch('/api/transcribe', {
        method: 'POST',
        body: new FormData(),
        keepalive: true,
      }).catch(() => {})
    } catch {
      // warm-up is best effort
    }
  }, [])

  const startListening = useCallback(async () => {
    const current = stageRef.current
    if (current === 'listening' || current === 'processing' || current === 'saving') return

    // Browsers only expose the microphone on HTTPS (or localhost). Over plain
    // http on a LAN IP every capture request is blocked.
    if (!window.isSecureContext) {
      setVoiceError('Mikrofon hanya bisa dipakai lewat HTTPS atau localhost. Buka lewat alamat https.')
      setErrorDetail('window.isSecureContext = false')
      setStage('idle')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Browser ini belum mendukung rekam suara. Ketik manual di bawah.')
      setErrorDetail(
        !navigator.mediaDevices?.getUserMedia
          ? 'navigator.mediaDevices.getUserMedia tidak tersedia'
          : 'MediaRecorder tidak tersedia'
      )
      setStage('idle')
      return
    }

    // Always start from a clean slate: a leftover stream keeps the mic busy and
    // getUserMedia can hang or return a dead track.
    releaseAudio()
    warmTranscribe()
    const session = ++sessionRef.current
    setVoiceError(null)
    setErrorDetail(null)
    setLastSaved(null)
    setTranscript('')
    setStage('listening')

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (err) {
      if (sessionRef.current !== session) return
      const name = err instanceof DOMException ? err.name : ''
      setVoiceError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Izin mikrofon ditolak. Izinkan akses mikrofon di pengaturan browser lalu coba lagi.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? 'Mikrofon tidak ditemukan di perangkat ini. Coba ketik manual di bawah.'
            : 'Tidak bisa membuka mikrofon. Tutup aplikasi lain yang memakainya lalu coba lagi.'
      )
      setErrorDetail(err instanceof Error ? `${err.name}: ${err.message}` : String(err))
      setStage('idle')
      return
    }

    // Session cancelled (navigation / another tap) while permission was open.
    if (sessionRef.current !== session || !mountedRef.current) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    streamRef.current = stream

    const mimeType = pickAudioMimeType()
    let recorder: MediaRecorder
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    } catch {
      stream.getTracks().forEach(track => track.stop())
      streamRef.current = null
      setVoiceError('Tidak bisa merekam di perangkat ini. Coba ketik manual di bawah.')
      setErrorDetail(`MediaRecorder gagal dibuat (${mimeType || 'default'})`)
      setStage('idle')
      return
    }

    recorderRef.current = recorder
    chunksRef.current = []
    recorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data)
    }
    recorder.onstop = () => {
      const type = recorder.mimeType || mimeType || 'audio/webm'
      const blob = new Blob(chunksRef.current, { type })
      chunksRef.current = []
      recorderRef.current = null
      releaseAudio()
      if (sessionRef.current !== session) return
      // One clip is transcribed and saved once, even if the browser reports
      // the end of the recording twice.
      if (submittedRef.current === session) return
      submittedRef.current = session
      void transcribeAndSave(blob, type)
    }

    try {
      // Timeslice keeps chunks flowing, so a long recording is never one blob.
      recorder.start(200)
    } catch {
      stream.getTracks().forEach(track => track.stop())
      streamRef.current = null
      recorderRef.current = null
      setVoiceError('Tidak bisa memulai perekaman. Coba lagi.')
      setStage('idle')
      return
    }

    startLevelMonitor(stream, session)

    // Hard cap so a forgotten recording never keeps the mic open.
    maxTimerRef.current = setTimeout(() => {
      if (sessionRef.current === session) stopRecording()
    }, MAX_RECORD_MS)
  }, [releaseAudio, setStage, startLevelMonitor, stopRecording, transcribeAndSave, warmTranscribe])

  // Cleanup on unmount. The setup re-arms `mountedRef`, because React
  // StrictMode runs setup → cleanup → setup in development and a ref stuck at
  // `false` would make every submit bail out.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionRef.current += 1
      const recorder = recorderRef.current
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch {
          // already stopping
        }
      }
      recorderRef.current = null
      releaseAudio()
    }
  }, [releaseAudio])

  // ── Review actions ─────────────────────────────────────────────────────────

  const reListen = () => {
    setResult(null)
    setSaveError(null)
    setTranscript('')
    setStage('idle')
  }

  // Keep category valid when the type toggle changes in review
  const switchType = (t: 'income' | 'expense') => {
    setTxType(t)
    const list = t === 'income' ? incomeCategories : expenseCategories
    setCategoryId(prev => (list.some(c => c.id === prev) ? prev : list[0]?.id ?? ''))
  }

  const save = async () => {
    const amountNum = parseInt(amount.replace(/\D/g, ''), 10) || 0
    if (amountNum <= 0) { setSaveError('Nominal harus lebih dari 0'); return }
    if (!accountId) { setSaveError('Rekening wajib dipilih'); return }
    if (!categoryId) { setSaveError('Kategori wajib dipilih'); return }

    setSaving(true)
    setSaveError(null)
    const { error } = await quickSaveTransactionAction({
      type: txType,
      amount: amountNum,
      account_id: accountId,
      category_id: categoryId,
      transaction_date: date || todayISO(),
      description: description || undefined,
    })

    if (error) {
      setSaveError(error)
      setSaving(false)
      return
    }
    const label = txType === 'income' ? 'Pemasukan' : 'Pengeluaran'
    router.push(`/transaksi?success=${label}+berhasil+dicatat`)
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  const listening = stage === 'listening'
  const busy = stage === 'processing' || stage === 'saving'
  const autoSaveIsOn = autoSave && micSupported

  return (
    <div className="min-h-screen bg-[#F0F4FF] dark:bg-[#0A0C14] text-gray-900 dark:text-white">
      {/* Top bar */}
      <header className="sticky top-0 z-30 flex items-center gap-3 px-4 h-14 backdrop-blur-xl border-b
        bg-white/95 dark:bg-[#0A0C14]/95 border-gray-200/50 dark:border-white/[0.06]">
        <BackButton label="" />
        <h1 className="text-base font-bold tracking-tight flex-1">Catat Suara</h1>
        {/* Auto-save switch */}
        <button
          type="button"
          onClick={toggleAutoSave}
          role="switch"
          aria-checked={autoSaveIsOn}
          aria-label="Simpan otomatis tanpa edit"
          className="flex items-center gap-2 active:scale-95 transition-transform"
        >
          <span className="hidden sm:block text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: autoSaveIsOn ? '#10b981' : undefined }}>
            <span className={autoSaveIsOn ? '' : 'text-gray-400 dark:text-white/40'}>Auto</span>
          </span>
          <span
            className="relative w-10 h-6 rounded-full transition-colors duration-200"
            style={{ backgroundColor: autoSaveIsOn ? '#10b981' : 'rgba(120,130,150,0.25)' }}
          >
            <span
              className="absolute top-1 left-1 w-4 h-4 rounded-full bg-white transition-transform duration-200"
              style={{ transform: autoSaveIsOn ? 'translateX(16px)' : 'translateX(0)' }}
            />
          </span>
        </button>
      </header>

      {/* Auto-save explainer (only when enabled) */}
      {autoSaveIsOn && stage !== 'review' && (
        <div className="max-w-lg mx-auto px-4">
          <div className="mt-3 flex items-center gap-2.5 px-4 py-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 animate-fade-in">
            <svg className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.25}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
            <p className="text-xs text-emerald-700 dark:text-emerald-300/90 leading-relaxed">
              <span className="font-semibold">Mode otomatis aktif</span> — cukup bicara, langsung tercatat. Tidak perlu isi form.
            </p>
          </div>
        </div>
      )}

      {/* ── Capture stage ── */}
      {stage !== 'review' && (
        <main className="max-w-lg mx-auto px-4 pb-44 pt-6">

          {/* Success after auto-save */}
          {lastSaved && (
            <div className="rounded-2xl bg-emerald-500/10 border border-emerald-500/25 px-4 py-4 animate-scale-in mb-5">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-emerald-500/20 flex items-center justify-center shrink-0">
                  <svg className="w-5 h-5 text-emerald-600 dark:text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-bold text-emerald-700 dark:text-emerald-400">Tercatat otomatis</p>
                  <p className="text-xs text-gray-600 dark:text-white/70 mt-0.5 truncate">
                    Rp{formatCurrency(lastSaved.amount)} · {lastSaved.description || lastSaved.category} · {lastSaved.category} · {lastSaved.accountName}
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-between mt-2">
                <p className="text-[11px] text-gray-400 dark:text-white/40">Tap mic saat siap untuk transaksi berikutnya.</p>
                <Link href="/transaksi" className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 underline underline-offset-2">
                  Lihat transaksi
                </Link>
              </div>
            </div>
          )}

          {/* State card — single precise indicator for listening / processing / idle */}
          <div className="rounded-3xl bg-white dark:bg-white/[0.04] border border-gray-200/60 dark:border-white/[0.08] px-6 py-8 shadow-sm">
            {listening && (
              <div className="flex flex-col items-center animate-fade-in">
                {/* Equalizer — driven by the real mic level, so it is obvious
                    that audio is actually being captured */}
                <div className="flex items-center gap-1.5 h-10" aria-hidden="true">
                  {[1, 0.55, 0.85, 0.7, 1, 0.6, 0.9, 0.5, 0.75].map((weight, i) => (
                    <span
                      key={i}
                      className="w-1.5 rounded-full h-10 transition-transform duration-75"
                      style={{
                        background: 'linear-gradient(180deg, #fca5a5, #ef4444)',
                        transformOrigin: 'center',
                        transform: `scaleY(${0.15 + level * weight * 0.85})`,
                      }}
                    />
                  ))}
                </div>
                <p className="mt-4 text-sm font-semibold">Mendengarkan…</p>
                <p className="mt-1 text-xs text-gray-400 dark:text-white/45 min-h-[2.5rem] px-2 text-center">
                  Bicara sekarang — berhenti sendiri saat kamu diam sebentar.
                </p>
              </div>
            )}

            {busy && (
              <div className="flex flex-col items-center animate-fade-in">
                {/* Processing — three clean pulse bars, brand blue */}
                <div className="flex items-center justify-center gap-2 h-10" aria-hidden="true">
                  {[0, 0.22, 0.44].map((d, i) => (
                    <span
                      key={i}
                      className="w-2 h-8 rounded-full bg-[#1d6af5]"
                      style={{ animation: `voicePulse 1.1s ease-in-out ${d}s infinite` }}
                    />
                  ))}
                </div>
                <p className="mt-4 text-sm font-semibold">
                  {stage === 'saving'
                    ? 'Menyimpan…'
                    : transcript
                      ? 'Menganalisis…'
                      : 'Mengenali suara…'}
                </p>
                {transcript && (
                  <p className="mt-1 text-xs text-gray-400 dark:text-white/45 truncate max-w-full">
                    &ldquo;{transcript}&rdquo;
                  </p>
                )}
              </div>
            )}

            {stage === 'idle' && !lastSaved && (
              <div className="flex flex-col items-center animate-fade-in">
                <div className="w-14 h-14 rounded-full bg-[#1d6af5]/10 flex items-center justify-center">
                  <svg className="w-7 h-7 text-[#1d6af5] dark:text-[#60a5fa]" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
                  </svg>
                </div>
                <p className="mt-4 text-sm font-semibold">
                  {micSupported ? 'Tap tombol mic, lalu bicara' : 'Mikrofon tidak didukung browser ini'}
                </p>
                <p className="mt-1 text-xs text-gray-400 dark:text-white/45 text-center">
                  {micSupported
                    ? 'Bicara biasa saja — Langsung Tercatat'
                    : 'Tetap bisa kok, ketik manual di bawah'}
                </p>
              </div>
            )}

            {stage === 'idle' && lastSaved && !listening && !busy && (
              <div className="flex flex-col items-center animate-fade-in">
                <p className="text-sm text-gray-500 dark:text-white/50">Mic siap untuk transaksi berikutnya</p>
                <p className="mt-1 text-xs text-gray-400 dark:text-white/35">atau ketik manual di bawah</p>
              </div>
            )}
          </div>

          {voiceError && (
            <div className="mt-4 rounded-2xl bg-red-500/10 border border-red-500/20 px-4 py-3 flex gap-2.5 animate-scale-in">
              <svg className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
              <div className="min-w-0">
                <p className="text-sm text-red-600 dark:text-red-400">{voiceError}</p>
                {errorDetail && (
                  <p className="mt-1 text-[11px] text-red-500/70 break-words">{errorDetail}</p>
                )}
              </div>
            </div>
          )}

          {/* Idle extra: manual input */}
          {(stage === 'idle' || listening) && (
            <div className="mt-8 stagger">
              <div className="rounded-2xl bg-white dark:bg-white/[0.04] border border-gray-200/60 dark:border-white/[0.08] p-4">
                <label htmlFor="suara-manual" className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
                  Atau ketik manual
                </label>
                <div className="flex gap-2">
                  <input
                    id="suara-manual"
                    type="text"
                    value={manualText}
                    onChange={e => setManualText(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && manualText.trim() && !busy) runParse(manualText) }}
                    placeholder="Ketik transaksi…"
                    className="input flex-1 min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => runParse(manualText)}
                    disabled={!manualText.trim() || busy}
                    className="btn-primary px-5 disabled:opacity-40"
                  >
                    Analisis
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>
      )}

      {/* ── Floating mic FAB — thumb zone, bottom center ── */}
      {stage !== 'review' && (
        <button
          type="button"
          onClick={() => (listening ? stopRecording() : void startListening())}
          disabled={busy || !micSupported}
          aria-label={listening ? 'Berhenti mendengarkan' : 'Mulai bicara'}
          className="fixed z-40 w-[72px] h-[72px] rounded-full flex items-center justify-center text-white
            transition-all duration-200 active:scale-90 disabled:opacity-40"
          style={{
            // Horizontally centered via margin instead of transform — an inline
            // transform would clobber Tailwind's active:scale-90 animation
            left: '50%',
            marginLeft: '-36px', // half of the 72px button
            bottom: 'calc(max(1.5rem, env(safe-area-inset-bottom)) + 0.5rem)',
            backgroundColor: listening ? '#ef4444' : '#1d6af5',
            boxShadow: listening
              ? '0 10px 30px rgba(239,68,68,0.5), 0 0 0 8px rgba(239,68,68,0.15)'
              : '0 10px 30px rgba(29,106,245,0.5), 0 0 0 8px rgba(29,106,245,0.15)',
          }}
        >
          {listening ? (
            <span className="w-6 h-6 rounded-md bg-white" aria-hidden="true" />
          ) : (
            <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
            </svg>
          )}
        </button>
      )}

      {/* ── Review stage (shown when auto-save is off or save failed) ── */}
      {stage === 'review' && result && (
        <main className="max-w-lg mx-auto px-4 pb-32 pt-4 animate-fade-up">
          {/* Confidence banner */}
          {(() => {
            const confidence = Number(result.confidence) || 0
            const label = confidence >= 0.75 ? 'Akurat' : confidence >= 0.4 ? 'Periksa kembali' : 'Kurang yakin'
            const color = confidence >= 0.75 ? '#10b981' : confidence >= 0.4 ? '#f59e0b' : '#ef4444'
            return (
              <div className="flex items-center gap-2 mb-2">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
                <p className="text-xs font-semibold" style={{ color }}>{label}</p>
                <p className="text-xs text-gray-400 dark:text-white/40">— periksa detail sebelum menyimpan</p>
              </div>
            )
          })()}

          {/* Original speech */}
          <div className="flex items-start gap-2 mb-4 text-gray-500 dark:text-white/40">
            <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
            </svg>
            <p className="text-sm italic line-clamp-2">&ldquo;{transcript}&rdquo;</p>
          </div>

          {/* Income / expense toggle */}
          <div className="grid grid-cols-2 gap-2 bg-white dark:bg-white/[0.05] border border-gray-200/60 dark:border-white/[0.08] rounded-2xl p-1.5 mb-3">
            <button
              type="button"
              onClick={() => switchType('expense')}
              className={`py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 active:scale-[0.97]
                ${txType === 'expense'
                  ? 'bg-red-500 text-white shadow-[0_2px_8px_rgba(239,68,68,0.4)]'
                  : 'text-gray-500 dark:text-white/50'}`}
              aria-pressed={txType === 'expense'}
            >
              Pengeluaran
            </button>
            <button
              type="button"
              onClick={() => switchType('income')}
              className={`py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 active:scale-[0.97]
                ${txType === 'income'
                  ? 'bg-emerald-500 text-white shadow-[0_2px_8px_rgba(16,185,129,0.4)]'
                  : 'text-gray-500 dark:text-white/50'}`}
              aria-pressed={txType === 'income'}
            >
              Pemasukan
            </button>
          </div>

          {/* Amount */}
          <div className={`bg-white dark:bg-white/[0.05] border rounded-2xl p-4 transition-colors
            ${txType === 'income' ? 'border-emerald-500/30' : 'border-red-500/30'}`}>
            <label className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
              {txType === 'income' ? 'Uang Masuk' : 'Uang Keluar'}
            </label>
            <div className="flex items-baseline gap-2">
              <span className={`text-lg font-medium ${txType === 'income' ? 'text-emerald-500' : 'text-red-500'}`}>Rp</span>
              <input
                type="text"
                inputMode="numeric"
                value={amount ? formatCurrency(parseInt(amount, 10)) : ''}
                onChange={e => setAmount(e.target.value.replace(/\D/g, ''))}
                className="flex-1 min-w-0 bg-transparent text-3xl font-bold tracking-tight outline-none text-gray-900 dark:text-white"
                placeholder="0"
                autoFocus
              />
            </div>
          </div>

          {/* Details */}
          <div className="mt-3 space-y-3">
            <div>
              <label className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
                Kategori
              </label>
              <CustomSelect
                id="suara-category"
                name="suara-category"
                value={categoryId}
                onChange={setCategoryId}
                placeholder="Pilih kategori"
                options={categories.map(c => ({ value: c.id, label: c.name, icon: c.icon }))}
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
                Rekening
              </label>
              <CustomSelect
                id="suara-account"
                name="suara-account"
                value={accountId}
                onChange={setAccountId}
                placeholder="Pilih rekening"
                options={accounts.map(a => ({ value: a.id, label: a.name }))}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="suara-date" className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
                  Tanggal
                </label>
                <input
                  id="suara-date"
                  type="date"
                  value={date}
                  onChange={e => setDate(e.target.value)}
                  className="input [color-scheme:light] dark:[color-scheme:dark]"
                />
              </div>

              <div>
                <label htmlFor="suara-desc" className="block text-[11px] font-semibold text-gray-400 dark:text-white/40 uppercase tracking-wider mb-2">
                  Keterangan
                </label>
                <input
                  id="suara-desc"
                  type="text"
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  className="input"
                  maxLength={200}
                  placeholder="Contoh: Jajan"
                />
              </div>
            </div>
          </div>

          {saveError && (
            <p className="mt-3 text-sm text-red-600 dark:text-red-400">{saveError}</p>
          )}

          {/* Actions */}
          <div className="mt-6 space-y-2.5">
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className={`w-full disabled:opacity-50 inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl font-semibold text-sm
                text-white active:scale-[0.97] disabled:active:scale-100 transition-all duration-200
                shadow-[0_4px_16px_rgba(0,0,0,0.15)]`}
              style={{ backgroundColor: txType === 'income' ? '#10b981' : '#1d6af5' }}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.25}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
              {saving ? 'Menyimpan…' : txType === 'income' ? 'Simpan Pemasukan' : 'Simpan Pengeluaran'}
            </button>
            <button
              type="button"
              onClick={reListen}
              className="btn-secondary w-full"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
              </svg>
              Ucapkan Ulang
            </button>
          </div>
        </main>
      )}

      <style>{`
        @keyframes voiceBar {
          0%, 100% { transform: scaleY(0.25); }
          50%      { transform: scaleY(1); }
        }
        @keyframes voicePulse {
          0%, 100% { transform: scaleY(0.35); opacity: 0.55; }
          50%      { transform: scaleY(1); opacity: 1; }
        }
      `}</style>
    </div>
  )
}
