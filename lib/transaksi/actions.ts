'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import {
  createTransaction,
  findRecentDuplicateTransaction,
  updateTransaction,
  deleteTransaction,
  type CreateTransactionInput,
} from './queries'

// A quick save retried within this window is the same record, not a new one.
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000

function parseAmount(raw: string | null): number {
  if (!raw) return 0
  return parseInt(raw.replace(/\D/g, ''), 10) || 0
}

function parseDate(raw: string | null): string {
  if (!raw) return new Date().toISOString().split('T')[0]
  return raw
}

export async function createTransactionAction(formData: FormData) {
  const type = formData.get('type') as CreateTransactionInput['type']
  const amount = parseAmount(formData.get('amount') as string | null)
  const account_id = formData.get('account_id') as string | null
  const category_id = formData.get('category_id') as string | null
  const transaction_date = parseDate(formData.get('transaction_date') as string | null)
  const description = (formData.get('description') as string | null) ?? undefined
  const note = (formData.get('note') as string | null) ?? undefined

  if (!type || (type !== 'income' && type !== 'expense')) return { error: 'Jenis transaksi tidak valid' }
  if (!amount || amount <= 0) return { error: 'Nominal harus lebih dari 0' }
  if (!account_id) return { error: 'Rekening wajib dipilih' }
  if (!category_id) return { error: 'Kategori wajib dipilih' }

  try {
    await createTransaction({ type, amount, account_id, category_id, transaction_date, description, note })
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Gagal menyimpan transaksi' }
  }

  revalidatePath('/transaksi')
  revalidatePath('/dashboard')
  const label = type === 'income' ? 'Pemasukan' : 'Pengeluaran'
  redirect(`/transaksi?success=${label}+berhasil+dicatat`)
}

export async function updateTransactionAction(id: string, formData: FormData) {
  const type = formData.get('type') as CreateTransactionInput['type']
  const amount = parseAmount(formData.get('amount') as string | null)
  const account_id = formData.get('account_id') as string | null
  const category_id = formData.get('category_id') as string | null
  const transaction_date = parseDate(formData.get('transaction_date') as string | null)
  const description = (formData.get('description') as string | null) ?? undefined
  const note = (formData.get('note') as string | null) ?? undefined

  if (!amount || amount <= 0) return { error: 'Nominal harus lebih dari 0' }
  if (!account_id) return { error: 'Rekening wajib dipilih' }
  if (!category_id) return { error: 'Kategori wajib dipilih' }

  try {
    await updateTransaction(id, { type, amount, account_id, category_id, transaction_date, description, note })
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Gagal memperbarui transaksi' }
  }

  revalidatePath('/transaksi')
  revalidatePath('/dashboard')
  redirect('/transaksi?success=Transaksi+berhasil+diperbarui')
}

/**
 * Quick-save an expense from the scan page (JSON-style server action,
 * no redirect — caller handles navigation and feedback).
 */
export async function quickSaveExpenseAction(input: {
  amount: number
  account_id: string
  category_id: string
  transaction_date: string
  description?: string
}): Promise<{ error?: string }> {
  if (!Number.isFinite(input.amount) || input.amount <= 0) return { error: 'Nominal harus lebih dari 0' }
  if (!input.account_id) return { error: 'Rekening wajib dipilih' }
  if (!input.category_id) return { error: 'Kategori wajib dipilih' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transaction_date)) return { error: 'Tanggal tidak valid' }

  try {
    await createTransaction({
      type: 'expense',
      amount: Math.round(input.amount),
      account_id: input.account_id,
      category_id: input.category_id,
      transaction_date: input.transaction_date,
      description: input.description?.trim() || undefined,
    })
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Gagal menyimpan transaksi' }
  }

  revalidatePath('/transaksi')
  revalidatePath('/dashboard')
  revalidatePath('/rekening')
  return {}
}

/**
 * Quick-save any transaction (income or expense) from the voice page
 * (JSON-style server action, no redirect — caller handles navigation).
 */
export async function quickSaveTransactionAction(input: {
  type: 'income' | 'expense'
  amount: number
  account_id: string
  category_id: string
  transaction_date: string
  description?: string
  /** Collapse a retry of the same capture into the row already written. */
  dedupe?: boolean
}): Promise<{ error?: string; duplicate?: boolean }> {
  if (input.type !== 'income' && input.type !== 'expense') return { error: 'Jenis transaksi tidak valid' }
  if (!Number.isFinite(input.amount) || input.amount <= 0) return { error: 'Nominal harus lebih dari 0' }
  if (!input.account_id) return { error: 'Rekening wajib dipilih' }
  if (!input.category_id) return { error: 'Kategori wajib dipilih' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transaction_date)) return { error: 'Tanggal tidak valid' }

  const record = {
    type: input.type,
    amount: Math.round(input.amount),
    account_id: input.account_id,
    category_id: input.category_id,
    transaction_date: input.transaction_date,
    description: input.description?.trim() || undefined,
  }

  try {
    // The client retries when the response is lost on a bad connection — that
    // retry must not turn one spoken transaction into two rows.
    if (input.dedupe) {
      const duplicate = await findRecentDuplicateTransaction(
        record,
        new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString(),
      )
      if (duplicate) return { duplicate: true }
    }

    await createTransaction(record)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Gagal menyimpan transaksi' }
  }

  revalidatePath('/transaksi')
  revalidatePath('/dashboard')
  revalidatePath('/rekening')
  return {}
}

export async function deleteTransactionAction(id: string) {
  try {
    await deleteTransaction(id)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Gagal menghapus transaksi' }
  }
  revalidatePath('/transaksi')
  revalidatePath('/dashboard')
  return { success: true }
}
