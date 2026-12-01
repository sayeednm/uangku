import { redirect } from 'next/navigation'
import { getSessionUser } from '@/lib/supabase/auth'
import AppLayout from '@/components/layout/AppLayout'
import ReportClient from '@/components/laporan/ReportClient'

export default async function LaporanPage() {
  const user = await getSessionUser()
  if (!user) redirect('/login')

  return (
    <AppLayout userEmail={user.email ?? ''}>
      <ReportClient initialPeriod="this_month" />
    </AppLayout>
  )
}
