import { createClient } from '@/lib/supabase/server'
import { NextResponse, NextRequest } from 'next/server'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { checkAiRateLimit } from '@/lib/utils/rateLimit'
import { parseSpokenText } from '@/lib/suara/parseLocal'

export const maxDuration = 60

const VALID_TYPES = ['income', 'expense']

/**
 * Parse free-form spoken text (e.g. "beli jajan 20 ribu") into a structured
 * transaction draft. Mirrors the scan-receipt route: auth check, Gemini call
 * with retry, then sanitize the returned JSON before trusting any field.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let text = ''
  try {
    const body = await request.json()
    text = typeof body?.text === 'string' ? body.text : ''
  } catch {
    return NextResponse.json({ error: 'Body tidak valid' }, { status: 400 })
  }

  if (!text.trim()) {
    return NextResponse.json({ error: 'Teks tidak boleh kosong' }, { status: 400 })
  }
  if (text.length > 500) {
    text = text.substring(0, 500)
  }

  // Fast path: everyday phrasing is fully deterministic. Answering here keeps
  // the response under ~1ms and saves a Gemini call (and quota) for the rare
  // sentences the local parser cannot resolve.
  const local = parseSpokenText(text)
  if (local) {
    return NextResponse.json(local)
  }

  // Per-user cap on expensive Gemini calls (abuse protection) — only the AI
  // path costs money, so the local fast path above is never throttled.
  if (!checkAiRateLimit(user.id).allowed) {
    return NextResponse.json({ error: 'Terlalu sering. Tunggu sebentar lagi, ya.' }, { status: 429 })
  }

  const apiKey = process.env.GOOGLE_AI_API_KEY
  if (!apiKey) {
    return NextResponse.json({ error: 'AI tidak dikonfigurasi' }, { status: 500 })
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey)
    // Low latency profile: gemini-3.6-flash is a thinking model — internal
    // thought tokens count against maxOutputTokens and would starve the tiny
    // JSON answer if the cap is low (finishReason MAX_TOKENS → unparseable
    // output). Thinking also costs seconds of latency, so disable it outright
    // for this simple extraction task. The GenerativeAI SDK types predate
    // thinkingConfig, hence the small cast.
    const model = genAI.getGenerativeModel({
      model: 'gemini-3.6-flash',
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 2048,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 },
      } as Parameters<typeof genAI.getGenerativeModel>[0]['generationConfig'],
    })

    // Compact prompt — every token on both sides costs latency. Also brief
    // retry for transient upstream failures (503 overload / 429 rate limit).
    const prompt = `Ubah kalimat lisan berikut (bahasa Indonesia santai) menjadi data transaksi. Jawab HANYA JSON, tanpa teks lain:
{"type":"expense"|"income","amount":<integer>,"description":"<maks 50 karakter>","category":"<dari list bawah>","confidence":<0..1>}

Aturan angka lisan: "20 ribu"=20000, "2 juta"=2000000, "dua belas setengah ribu"=12500, "7 k"=7000.
type=income untuk uang masuk (gaji, bonus, hadiah); expense untuk belanja/uang keluar.
Kategori pengeluaran valid: Makanan, Transportasi, Belanja, Tagihan, Rumah, Kesehatan, Hiburan, Pendidikan, Pakaian, Keluarga, Lainnya.
Kategori pemasukan valid: Gaji, Bonus, Hadiah, Investasi, Lainnya.
Jika tidak ada nominal: {"error":"Tidak ada nominal yang terdeteksi"}

Kalimat: "${text}"`

    let result
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        result = await model.generateContent(prompt)
        break
      } catch (aiErr) {
        const status = (aiErr as { status?: number })?.status
        const transient = status === 503 || status === 429 || status === 500
        console.error(`[parse-voice] attempt ${attempt}/2 failed:`, status ?? aiErr)
        if (!transient || attempt === 2) throw aiErr
        await new Promise(r => setTimeout(r, 700))
      }
    }
    const responseText = result!.response.text().trim()

    // responseMimeType should already guarantee JSON; still fall back to the
    // first {...} block so one stray word doesn't turn a valid parse into 422.
    let parsed: Record<string, unknown>
    try {
      const cleaned = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        const start = cleaned.indexOf('{')
        const end = cleaned.lastIndexOf('}')
        if (start === -1 || end <= start) throw new Error('no json object')
        parsed = JSON.parse(cleaned.slice(start, end + 1))
      }
    } catch {
      return NextResponse.json({ error: 'Gagal membaca kalimat. Coba ucapkan lagi.' }, { status: 422 })
    }

    if (parsed.error) {
      return NextResponse.json(
        { error: typeof parsed.error === 'string' ? parsed.error : 'Tidak dapat membaca kalimat' },
        { status: 422 }
      )
    }

    const amount = Math.round(Number(parsed.amount))
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json(
        { error: 'Nominal tidak terdeteksi. Coba sebutkan nominalnya jelas.' },
        { status: 422 }
      )
    }

    const VALID_CATEGORIES = [
      'Makanan', 'Transportasi', 'Belanja', 'Tagihan', 'Rumah', 'Kesehatan',
      'Hiburan', 'Pendidikan', 'Pakaian', 'Keluarga', 'Gaji', 'Bonus',
      'Hadiah', 'Investasi', 'Lainnya',
    ]
    const requested = typeof parsed.category === 'string' ? parsed.category.trim() : ''
    const category = VALID_CATEGORIES.find(c => c.toLowerCase() === requested.toLowerCase()) ?? 'Lainnya'

    const requestedType = typeof parsed.type === 'string' ? parsed.type : ''
    const type = VALID_TYPES.includes(requestedType) ? (requestedType as 'income' | 'expense') : 'expense'

    return NextResponse.json({
      type,
      amount,
      description: typeof parsed.description === 'string' ? parsed.description.substring(0, 200) : '',
      category,
      confidence: Number(parsed.confidence) || 0,
    })
  } catch (err) {
    console.error('[parse-voice]', err)
    return NextResponse.json({ error: 'Terjadi kesalahan. Coba lagi.' }, { status: 500 })
  }
}
