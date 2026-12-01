import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { getSessionUser } from '@/lib/supabase/auth'
import AppLayout from '@/components/layout/AppLayout'
import DashboardDataLoader from './DashboardDataLoader'
import ActionFeedback from '@/components/ui/ActionFeedback'

export default async function DashboardPage() {
  const user = await getSessionUser()
  if (!user) redirect('/login')

  return (
    <AppLayout userEmail={user.email ?? ''}>
      <Suspense fallback={null}><ActionFeedback /></Suspense>
      <Suspense fallback={null}>
        <DashboardDataLoader />
      </Suspense>
    </AppLayout>
  )
}
