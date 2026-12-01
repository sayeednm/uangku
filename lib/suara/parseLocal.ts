/**
 * Deterministic parser for spoken Indonesian transaction notes.
 *
 * Purpose: make the common case ("beli jajan 20 ribu") instant — no network
 * round-trip to the AI. The AI route is still the fallback for sentences this
 * parser is not sure about, so it stays conservative: it only answers when it
 * found exactly one plausible nominal and nothing looks ambiguous.
 *
 * Shared by the client (instant path) and the API route (fast path before
 * spending a Gemini call).
 */

export interface LocalParseResult {
  type: 'income' | 'expense'
  amount: number
  description: string
  category: string
  confidence: number
}

const NUM_WORDS: Record<string, number> = {
  nol: 0,
  satu: 1,
  dua: 2,
  tiga: 3,
  empat: 4,
  lima: 5,
  enam: 6,
  tujuh: 7,
  delapan: 8,
  sembilan: 9,
  sepuluh: 10,
  sebelas: 11,
}

const NUMBER_LEADERS = new Set([
  ...Object.keys(NUM_WORDS),
  'seratus',
  'seribu',
  'sejuta',
  'setengah',
  'puluh',
  'ratus',
  'belas',
])

const MULTIPLIERS: Record<string, number> = {
  ribu: 1_000,
  rebu: 1_000,
  rb: 1_000,
  ewu: 1_000,
  k: 1_000,
  juta: 1_000_000,
  jt: 1_000_000,
  miliar: 1_000_000_000,
  milyar: 1_000_000_000,
}

// Words that carry no meaning for the description ("tolong catat ...").
const FILLER_WORDS = new Set([
  'tolong',
  'catat',
  'catet',
  'tambahkan',
  'tambahin',
  'tambah',
  'input',
  'masukkan',
  'transaksi',
  'pengeluaran',
  'pemasukan',
  'aku',
  'saya',
  'gue',
  'gw',
  'tadi',
  'barusan',
  'sekarang',
  'ini',
  'itu',
  'rupiah',
  'perak',
  'uang',
])

const INCOME_WORDS = [
  'gaji', 'gajian', 'upah', 'thr', 'bonus', 'komisi', 'hadiah', 'kado',
  'investasi', 'dividen', 'bunga', 'saham', 'reksadana', 'freelance',
  'proyek', 'honor', 'masuk', 'terima', 'diterima', 'dapat', 'dapet',
  'pemasukan', 'income', 'jualan', 'jual', 'untung', 'cashback', 'refund',
]

const EXPENSE_WORDS = [
  'beli', 'belanja', 'bayar', 'jajan', 'makan', 'minum', 'bensin', 'isi',
  'parkir', 'tagihan', 'listrik', 'sewa', 'keluar', 'pengeluaran', 'donasi',
  'sedekah', 'zakat', 'cicilan', 'pulsa', 'kuota', 'ojek', 'grab', 'gojek',
  'tol', 'servis', 'service', 'obat', 'dokter', 'nonton', 'langganan',
]

// Ordered: first category whose keyword appears wins, so put the specific
// ones before the generic ("beli" → Belanja must lose to "jajan" → Makanan).
const EXPENSE_CATEGORIES: { name: string; keywords: string[] }[] = [
  {
    name: 'Makanan',
    keywords: ['makan', 'jajan', 'minum', 'kopi', 'bakso', 'nasi', 'warung', 'resto', 'restoran', 'kafe', 'cafe', 'sarapan', 'cemilan', 'snack', 'roti', 'ayam', 'mie', 'mi', 'sate', 'bubur'],
  },
  {
    name: 'Transportasi',
    keywords: ['bensin', 'bbm', 'pertalite', 'pertamax', 'ojek', 'grab', 'gojek', 'tol', 'parkir', 'bus', 'kereta', 'tiket', 'transport', 'angkot', 'travel', 'taksi', 'taxi'],
  },
  {
    name: 'Tagihan',
    keywords: ['tagihan', 'listrik', 'pln', 'air', 'pdam', 'internet', 'wifi', 'pulsa', 'kuota', 'paket', 'bpjs', 'asuransi', 'kartu kredit', 'cicilan', 'angsuran'],
  },
  {
    name: 'Rumah',
    keywords: ['rumah', 'sewa', 'kontrakan', 'kos', 'perbaikan', 'perabot', 'sabun', 'cuci', 'dapur', 'galon'],
  },
  {
    name: 'Kesehatan',
    keywords: ['obat', 'dokter', 'klinik', 'rumah sakit', 'vitamin', 'kesehatan', 'masker', 'periksa'],
  },
  {
    name: 'Pendidikan',
    keywords: ['buku', 'kursus', 'sekolah', 'kuliah', 'pendidikan', 'les', 'semester', 'atk'],
  },
  {
    name: 'Pakaian',
    keywords: ['baju', 'celana', 'sepatu', 'pakaian', 'tas', 'jaket', 'kaos', 'sandal'],
  },
  {
    name: 'Hiburan',
    keywords: ['nonton', 'bioskop', 'game', 'langganan', 'netflix', 'spotify', 'hiburan', 'liburan', 'wisata', 'konser'],
  },
  {
    name: 'Keluarga',
    keywords: ['keluarga', 'anak', 'istri', 'suami', 'orang tua', 'ortu', 'adik', 'kakak', 'ibu', 'bapak'],
  },
  {
    name: 'Belanja',
    keywords: ['belanja', 'beli', 'supermarket', 'indomaret', 'alfamart', 'minimarket', 'sayur', 'buah', 'belanjaan', 'shopee', 'tokopedia'],
  },
]

const INCOME_CATEGORIES: { name: string; keywords: string[] }[] = [
  { name: 'Gaji', keywords: ['gaji', 'gajian', 'upah', 'thr'] },
  { name: 'Freelance', keywords: ['freelance', 'proyek', 'klien', 'honor', 'jasa'] },
  { name: 'Bonus', keywords: ['bonus', 'komisi'] },
  { name: 'Hadiah', keywords: ['hadiah', 'kado', 'angpao'] },
  { name: 'Investasi', keywords: ['investasi', 'dividen', 'bunga', 'saham', 'reksadana', 'deposito'] },
]

function normalize(input: string): string {
  let s = input.toLowerCase()
  s = s.replace(/\brp\.?\s*/g, ' ')
  // 20.000 / 20,000 → 20000
  s = s.replace(/(\d)[.,](\d{3})(?!\d)/g, '$1$2')
  // 1,5 → 1.5
  s = s.replace(/(\d),(\d)/g, '$1.$2')
  // 20rb / 25k / 2jt → "20 rb"
  s = s.replace(/(\d)(rb|ribu|rebu|jt|juta)\b/g, '$1 $2')
  s = s.replace(/[^a-z0-9.,\s]/g, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

function scanAmountAt(tokens: string[], start: number): { value: number; end: number } | null {
  const first = tokens[start]
  let value = 0
  let i = start

  if (/^\d+(\.\d+)?$/.test(first)) {
    value = parseFloat(first)
    i = start + 1
  } else if (NUMBER_LEADERS.has(first)) {
    let current = 0
    let half = false
    while (i < tokens.length) {
      const t = tokens[i]
      if (NUM_WORDS[t] !== undefined) {
        current += NUM_WORDS[t]
      } else if (t === 'puluh') {
        current = Math.max(current, 1) * 10
      } else if (t === 'ratus') {
        current = Math.max(current, 1) * 100
      } else if (t === 'belas') {
        current += 10
      } else if (t === 'seratus') {
        current += 100
      } else if (t === 'seribu') {
        current += 1_000
      } else if (t === 'sejuta') {
        current += 1_000_000
      } else if (t === 'setengah') {
        half = true
      } else {
        break
      }
      i++
    }
    value = half ? (current === 0 ? 0.5 : current - 0.5) : current
  } else {
    return null
  }

  const mult = MULTIPLIERS[tokens[i]]
  if (mult) {
    value *= mult
    i++
  }

  if (!Number.isFinite(value) || value <= 0) return null
  return { value, end: i }
}

function hasWord(words: Set<string>, token: string): boolean {
  return words.has(token)
}

function matchCategory(text: string, list: { name: string; keywords: string[] }[]): string | null {
  for (const entry of list) {
    for (const kw of entry.keywords) {
      const pattern = new RegExp(`(^|[^a-z])${kw}([^a-z]|$)`)
      if (pattern.test(text)) return entry.name
    }
  }
  return null
}

function buildDescription(tokens: string[], amountSpan: { start: number; end: number }, fallback: string): string {
  const kept = tokens.filter((t, idx) => (idx < amountSpan.start || idx >= amountSpan.end) && !FILLER_WORDS.has(t))
  const text = kept.join(' ').replace(/\s+/g, ' ').trim()
  const result = (text || fallback).slice(0, 50).trim()
  return result.charAt(0).toUpperCase() + result.slice(1)
}

/**
 * Returns a parsed transaction when the sentence is unambiguous, otherwise
 * `null` so the caller can fall back to the AI.
 */
export function parseSpokenText(input: string): LocalParseResult | null {
  const normalized = normalize(input)
  if (!normalized) return null

  const tokens = normalized.split(' ')
  const matches: { value: number; start: number; end: number }[] = []

  for (let i = 0; i < tokens.length; i++) {
    const hit = scanAmountAt(tokens, i)
    if (hit) {
      matches.push({ value: hit.value, start: i, end: hit.end })
      i = hit.end - 1
    }
  }

  // No nominal, or several (ambiguous: "beli 2 baju 100 ribu") → let the AI decide.
  if (matches.length !== 1) return null

  const amount = Math.round(matches[0].value)
  if (amount <= 0) return null

  const wordSet = new Set(tokens)
  const income = INCOME_WORDS.some(w => (w.includes(' ') ? normalized.includes(w) : hasWord(wordSet, w)))
  const expense = EXPENSE_WORDS.some(w => hasWord(wordSet, w))

  // Explicit spending language wins over a generic income word ("dapat
  // struk belanja" should not become income).
  let type: 'income' | 'expense' = income && !expense ? 'income' : 'expense'
  if (!income && !expense) type = 'expense'

  const category =
    type === 'income'
      ? matchCategory(normalized, INCOME_CATEGORIES) ?? 'Lainnya'
      : matchCategory(normalized, EXPENSE_CATEGORIES) ?? 'Lainnya'

  return {
    type,
    amount,
    description: buildDescription(tokens, matches[0], category),
    category,
    confidence: matchCategory(normalized, type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES) ? 0.92 : 0.8,
  }
}
