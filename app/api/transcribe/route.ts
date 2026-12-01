import { createClient } from '@/lib/supabase/server'
import { NextResponse, NextRequest } from 'next/server'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { checkTranscribeRateLimit } from '@/lib/utils/rateLimit'

export const maxDuration = 60

// A 20-second Opus clip is well under 200 KB; anything above this cap is not a
// phone recording and is rejected before it reaches the AI.
const MAX_BYTES = 6 * 1024 * 1024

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
 * Transcribe a short spoken clip into Indonesian text.
 *
 * Why this exists: the browser SpeechRecognition API is unavailable or broken
 * on a large share of Android/in-app browsers, so recording through it looked
 * dead. The client now records real audio with MediaRecorder and this route
 * turns it into text with the same Gemini model the parser already uses.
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
    const genAI = new GoogleGenerativeAI(apiKey)
    // Same low-latency profile as the parser: no thinking tokens, so the answer
    // comes back in a couple of seconds instead of tens.
    const model = genAI.getGenerativeModel({
      model: 'gemini-3.6-flash',
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 1024,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 },
      } as Parameters<typeof genAI.getGenerativeModel>[0]['generationConfig'],
    })

    const prompt = `Transkripsikan rekaman suara bahasa Indonesia ini apa adanya, persis seperti yang diucapkan. Jangan menambah, meringkas, menerjemahkan, atau menjelaskan apa pun. Jika tidak ada suara yang jelas, kembalikan teks kosong. Jawab HANYA JSON: {"text":"<transkrip>"}`

    let result
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        result = await model.generateContent([
          { text: prompt },
          { inlineData: { mimeType, data: bytes.toString('base64') } },
        ])
        break
      } catch (aiErr) {
        const status = (aiErr as { status?: number })?.status
        const transient = status === 503 || status === 429 || status === 500
        console.error(`[transcribe] attempt ${attempt}/2 failed:`, status ?? aiErr)
        if (!transient || attempt === 2) throw aiErr
        await new Promise(r => setTimeout(r, 500))
      }
    }

    const responseText = result!.response.text().trim()

    let parsed: Record<string, unknown> = {}
    try {
      const cleaned = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        const start = cleaned.indexOf('{')
        const end = cleaned.lastIndexOf('}')
        parsed = start !== -1 && end > start
          ? JSON.parse(cleaned.slice(start, end + 1))
          : { text: cleaned }
      }
    } catch {
      return NextResponse.json({ error: 'Gagal membaca rekaman. Coba lagi.' }, { status: 422 })
    }

    const text = typeof parsed.text === 'string' ? parsed.text.replace(/\s+/g, ' ').trim() : ''
    if (!text) {
      return NextResponse.json(
        { error: 'Suara tidak terbaca. Coba bicara lebih jelas.' },
        { status: 422 }
      )
    }

    return NextResponse.json({ text: text.substring(0, 500) })
  } catch (err) {
    console.error('[transcribe]', err)
    return NextResponse.json({ error: 'Gagal mengenali suara. Coba lagi.' }, { status: 500 })
  }
}
