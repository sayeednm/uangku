import { createClient } from '@/lib/supabase/server'
import { NextResponse, NextRequest } from 'next/server'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { checkTranscribeRateLimit } from '@/lib/utils/rateLimit'

export const maxDuration = 60

// A 20-second Opus clip is well under 200 KB; anything above this cap is not a
// phone recording and is rejected before it reaches the AI.
const MAX_BYTES = 6 * 1024 * 1024

// Hard budget per Gemini attempt. Without it a hung upstream request (seen as
// 503 "high demand" that never settles) kept the page on "Mengenali suara…"
// for the whole client timeout instead of failing over to the backup model.
const MODEL_TIMEOUT_MS = 10_000

const ALLOWED_MIME = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
])

/**
 * Strip the wrapping some models still add (code fence, quotes, a
 * "Transkrip:" prefix) so only the spoken words reach the parser.
 */
function cleanTranscript(raw: string): string {
  let text = raw.trim()
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim()
  text = text.replace(/^(transkrip(?:si)?|hasil(?:\s+transkripsi)?)\s*[:\-]\s*/i, '')
  text = text.replace(/^["'“”]+/, '').replace(/["'“”]+$/, '')
  text = text.replace(/\s+/g, ' ').trim()

  // The model writes money with thousand separators ("Rp50.000") but drops
  // digits on longer amounts ("Rp125.0" for 125 ribu), which the parser would
  // read as 125 rupiah. Pad a short separator group back to a full thousand.
  text = text.replace(/\bRp\s*(\d{1,3})\.(\d{1,2})\b/gi, (_, whole: string, frac: string) =>
    `Rp${whole}.${frac.padEnd(3, '0')}`
  )

  return text
}

/**
 * Transcribe a short spoken clip into Indonesian text.
 *
 * Why this exists: the browser SpeechRecognition API is unavailable or broken
 * on a large share of Android/in-app browsers, so recording through it looked
 * dead. The client now records real audio with MediaRecorder and this route
 * turns it into text with Gemini's dedicated transcription model.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let file: File | null = null
  try {
    const form = await request.formData()
    const value = form.get('audio')
    if (value instanceof File) file = value
  } catch {
    return NextResponse.json({ error: 'Rekaman tidak valid' }, { status: 400 })
  }

  if (!file || file.size === 0) {
    return NextResponse.json({ error: 'Rekaman kosong' }, { status: 400 })
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: 'Rekaman terlalu besar' }, { status: 413 })
  }

  // Blob types arrive as "audio/webm;codecs=opus" — the container is enough.
  const mimeType = (file.type || 'audio/webm').split(';')[0].trim().toLowerCase()
  if (!ALLOWED_MIME.has(mimeType)) {
    return NextResponse.json({ error: 'Format audio tidak didukung' }, { status: 415 })
  }

  if (!checkTranscribeRateLimit(user.id).allowed) {
    return NextResponse.json({ error: 'Terlalu sering. Tunggu sebentar lagi, ya.' }, { status: 429 })
  }

  const apiKey = process.env.GOOGLE_AI_API_KEY
  if (!apiKey) {
    return NextResponse.json({ error: 'AI tidak dikonfigurasi' }, { status: 500 })
  }

  try {
    const bytes = Buffer.from(await file.arrayBuffer())
    const base64 = bytes.toString('base64')
    const genAI = new GoogleGenerativeAI(apiKey)

    const prompt = 'Transkripsikan rekaman suara bahasa Indonesia ini apa adanya, persis seperti yang diucapkan. Jangan menambah, meringkas, menerjemahkan, atau menjelaskan apa pun. Jika tidak ada suara yang jelas, balas kosong. Balas HANYA teks transkrip, tanpa tanda kutip.'

    // gemini-3.5-transcribe is Google's dedicated speech-to-text model and
    // answers a short clip in ~1-2 seconds. The general flash models were the
    // reason voice capture looked dead: the same audio request came back as
    // upstream 503 "high demand" (one call hung for over three minutes), so the
    // page sat on "Mengenali suara…" until it timed out.
    // gemini-3.1-flash-lite is the backup when the transcribe model is full.
    // Alternate primary and backup so a stalled primary costs one 10s window
    // before the backup gets its turn, not two. Worst case 3 × 10s, still
    // inside the client's 45s timeout.
    const ATTEMPTS = ['gemini-3.5-transcribe', 'gemini-3.1-flash-lite', 'gemini-3.5-transcribe']
    let transcript = ''
    let answered = false
    let lastErr: unknown = null

    for (let attempt = 0; attempt < ATTEMPTS.length; attempt++) {
      const modelName = ATTEMPTS[attempt]
      const model = genAI.getGenerativeModel({
        model: modelName,
        // No JSON mode here: gemini-3.5-transcribe rejects it outright.
        generationConfig: { temperature: 0, maxOutputTokens: 512 },
      })
      // Bound every attempt so a stalled request becomes a timeout we can
      // retry or fail over from, rather than an open-ended wait.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS)
      const startedAt = Date.now()
      try {
        const result = await model.generateContent(
          [
            { text: prompt },
            { inlineData: { mimeType, data: base64 } },
          ],
          { signal: controller.signal }
        )
        transcript = cleanTranscript(result.response.text())
        answered = true
        break
      } catch (aiErr) {
        lastErr = aiErr
        const status = (aiErr as { status?: number })?.status
        const timedOut = controller.signal.aborted
        const retryable =
          timedOut || status === undefined || status === 404 || status === 503 || status === 429 || status === 500
        console.error(
          `[transcribe] ${modelName} attempt ${attempt + 1}/${ATTEMPTS.length} failed after ${Date.now() - startedAt}ms:`,
          timedOut ? 'timeout' : status ?? aiErr
        )
        // A malformed clip will be rejected by every model, so retrying it is
        // pointless; a missing model, a stalled request or a server hiccup may
        // still succeed on the next attempt.
        if (status === 400 || status === 422 || !retryable) break
        await new Promise(r => setTimeout(r, 300))
      } finally {
        clearTimeout(timer)
      }
    }

    if (!answered) {
      const status = (lastErr as { status?: number })?.status
      // The clip itself was rejected (unreadable/unsupported) — that is a
      // "say it again", not a server failure.
      if (status === 400 || status === 404 || status === 422) {
        return NextResponse.json(
          { error: 'Suara tidak terbaca. Coba bicara lebih jelas.', detail: `Gemini ${status}` },
          { status: 422 }
        )
      }
      throw lastErr ?? new Error('empty transcript')
    }

    if (!transcript) {
      return NextResponse.json(
        { error: 'Suara tidak terbaca. Coba bicara lebih jelas.' },
        { status: 422 }
      )
    }

    return NextResponse.json({ text: transcript.substring(0, 500) })
  } catch (err) {
    // Surface the upstream status to the client's small detail line: it is the
    // difference between "the key is wrong" and "this clip is unreadable".
    const status = (err as { status?: number })?.status
    console.error(`[transcribe] failed (${mimeType}, ${file.size} bytes)`, status ?? '', err)
    return NextResponse.json(
      {
        error: 'Gagal mengenali suara. Coba lagi.',
        detail: status ? `Gemini ${status}` : err instanceof Error ? err.name : undefined,
      },
      { status: 500 }
    )
  }
}
