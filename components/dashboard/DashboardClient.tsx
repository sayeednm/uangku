'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getPeriodRange, getCurrentMonthLabel, type PeriodKey } from '@/lib/utils/date'
import PeriodSelector from './PeriodSelector'
import BalanceSummary from './BalanceSummary'
import RecentTransactions from './RecentTransactions'
import AccountsOverview from './AccountsOverview'
import CategorySpending from './CategorySpending'
import DashboardSkeleton from './DashboardSkeleton'
import DashboardError from './DashboardError'
import OnboardingEmpty from './OnboardingEmpty'
import OnboardingTour from './OnboardingTour'
import { Suspense } from 'react'
import type { DashboardData } from '@/lib/dashboard/queries'

interface DashboardClientProps {
  initialData: DashboardData
  initialPeriod: PeriodKey
}

export default function DashboardClient({ initialData, initialPeriod }: DashboardClientProps) {
  const [period, setPeriod] = useState<PeriodKey>(initialPeriod)
  const [data, setData] = useState<DashboardData>(initialData)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const mounted = useRef(false)
  const realtimeReady = useRef(false)
  const [displayName, setDisplayName] = useState<string | null>(null)

  // Greeting is personal — fetch the user's name once (metadata or email prefix)
  useEffect(() => {
    const supabase = createClient()
    supabase.auth.getUser()
      .then(({ data }) => {
        if (!data.user) return
        const meta = (data.user.user_metadata ?? {}) as { full_name?: string; name?: string }
        const raw = (meta.full_name || meta.name || data.user.email?.split('@')[0] || '').trim()
        if (raw) {
          const firstWord = raw.split(/\s+/)[0]
          setDisplayName(firstWord.charAt(0).toUpperCase() + firstWord.slice(1))
        }
      })
      .catch(() => { /* greeting stays generic */ })
  }, [])
  // Fetch only period-sensitive data on period change
  const fetchPeriodData = useCallback(async (p: PeriodKey) => {
    setLoading(true)
    setError(false)
    try {
      const supabase = createClient()
      const { start, end } = getPeriodRange(p)

      // One query drives both the income/expense summary and the category
      // breakdown — the second (expense-only) query was pure overhead.
      const txRes = await supabase
        .from('transactions')
        .select('type, amount, category:categories(id,name,icon,color)')
        .gte('transaction_date', start)
        .lte('transaction_date', end)

      if (txRes.error) throw txRes.error

      let income = 0, expense = 0

      type CatShape = { id: string; name: string; icon: string | null; color: string | null }
      const catMap = new Map<string, { category_id: string; category_name: string; category_icon: string | null; category_color: string | null; total: number }>()
      for (const row of txRes.data ?? []) {
        if (row.type === 'income') {
          income += row.amount
          continue
        }
        expense += row.amount
        const cat = row.category as unknown as CatShape | null
        if (!cat) continue
        const ex = catMap.get(cat.id)
        if (ex) ex.total += row.amount
        else catMap.set(cat.id, { category_id: cat.id, category_name: cat.name, category_icon: cat.icon, category_color: cat.color, total: row.amount })
      }

      setData(prev => ({
        ...prev,
        periodSummary: { income, expense },
        categorySpending: Array.from(catMap.values()).sort((a, b) => b.total - a.total).slice(0, 6),
      }))
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  // Period change — skip on mount (initialData already has correct period data)
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return }
    fetchPeriodData(period)
  }, [period, fetchPeriodData])

  // Realtime — only refresh after a short delay to avoid double-load on navigation
  useEffect(() => {
    const supabase = createClient()

    // Delay realtime subscription so it doesn't fire immediately on mount
    const setupTimer = setTimeout(() => {
      realtimeReady.current = true

      const channel = supabase
        .channel('dashboard-rt')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions' },
          async () => {
            if (!realtimeReady.current) return
            try {
              const { start, end } = getPeriodRange(period)
              const supabase2 = createClient()

              // Accounts first (their ids scope the balance queries), then all
              // remaining reads in one parallel round — 5 requests, not 6.
              const accRes = await supabase2
                .from('accounts')
                .select('*')
                .eq('is_archived', false)
                .order('created_at', { ascending: true })

              if (!accRes.data) return

              const ids = accRes.data.map(a => a.id)
              const [recentRes, periodRes, txRes, transfersRes] = await Promise.all([
                supabase2.from('transactions').select('*, category:categories(id,name,icon,color,type), account:accounts(id,name,type)').order('transaction_date', { ascending: false }).order('created_at', { ascending: false }).limit(10),
                supabase2.from('transactions').select('type, amount').gte('transaction_date', start).lte('transaction_date', end),
                supabase2.from('transactions').select('account_id, type, amount').in('account_id', ids),
                supabase2.from('transfers').select('from_account_id, to_account_id, amount')
                  .or(`from_account_id.in.(${ids.join(',')}),to_account_id.in.(${ids.join(',')})`),
              ])

              const incMap = new Map<string, number>()
              const expMap = new Map<string, number>()
              const tfInMap = new Map<string, number>()
              const tfOutMap = new Map<string, number>()

              for (const t of txRes.data ?? []) {
                if (t.type === 'income') incMap.set(t.account_id, (incMap.get(t.account_id) ?? 0) + t.amount)
                else expMap.set(t.account_id, (expMap.get(t.account_id) ?? 0) + t.amount)
              }
              for (const t of transfersRes.data ?? []) {
                tfInMap.set(t.to_account_id, (tfInMap.get(t.to_account_id) ?? 0) + t.amount)
                tfOutMap.set(t.from_account_id, (tfOutMap.get(t.from_account_id) ?? 0) + t.amount)
              }

              const accounts = accRes.data.map(a => ({
                ...a,
                current_balance: a.initial_balance + (incMap.get(a.id) ?? 0) - (expMap.get(a.id) ?? 0) + (tfInMap.get(a.id) ?? 0) - (tfOutMap.get(a.id) ?? 0),
              }))

              let pIncome = 0, pExpense = 0
              for (const r of periodRes.data ?? []) {
                if (r.type === 'income') pIncome += r.amount
                else pExpense += r.amount
              }

              setData(prev => ({
                ...prev,
                accounts,
                totalBalance: accounts.reduce((s, a) => s + a.current_balance, 0),
                recentTransactions: (recentRes.data ?? []) as typeof prev.recentTransactions,
                periodSummary: { income: pIncome, expense: pExpense },
              }))
            } catch { /* silent */ }
          }
        )
        .subscribe()

      return () => { supabase.removeChannel(channel) }
    }, 1500) // Wait 1.5s before setting up realtime — avoids double fetch on navigation

    return () => {
      clearTimeout(setupTimer)
      realtimeReady.current = false
    }
  }, [period]) // eslint-disable-line react-hooks/exhaustive-deps

  const periodLabel = getPeriodRange(period).label
  const monthLabel = getCurrentMonthLabel()

  // Time-of-day greeting, refreshed on each mount
  const hour = new Date().getHours()
  const greeting = hour < 11 ? 'Selamat pagi' : hour < 15 ? 'Selamat siang' : hour < 19 ? 'Selamat sore' : 'Selamat malam'

  return (
    <div className="space-y-10">
      <div className="animate-fade-up mb-4">
        <p className="text-xs text-gray-400 dark:text-gray-500 font-semibold tracking-wide uppercase">
          {greeting}{displayName ? `, ${displayName}` : ''}
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white tracking-tight mt-0.5">
          Ringkasan Keuangan
        </h1>
        <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
          {monthLabel} — berikut gambaran keuangan kamu
        </p>
        <div className="mt-3">
          <PeriodSelector value={period} onChange={setPeriod} />
        </div>
      </div>

      {loading ? (
        <DashboardSkeleton />
      ) : error ? (
        <DashboardError onRetry={() => fetchPeriodData(period)} />
      ) : data.accounts.length === 0 && data.recentTransactions.length === 0 ? (
        <OnboardingEmpty />
      ) : (
        <>
          <BalanceSummary totalBalance={data.totalBalance} periodSummary={data.periodSummary} periodLabel={periodLabel} />
          <RecentTransactions transactions={data.recentTransactions} />
          <AccountsOverview accounts={data.accounts} />
          <CategorySpending data={data.categorySpending} periodLabel={periodLabel} />
          <Suspense fallback={null}><OnboardingTour /></Suspense>
        </>
      )}
    </div>
  )
}
