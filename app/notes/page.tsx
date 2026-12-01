import { redirect } from 'next/navigation'
import { getSessionUser } from '@/lib/supabase/auth'
import AppLayout from '@/components/layout/AppLayout'
import NotesClient from './NotesClient'

export const metadata = { title: 'Catatan - Uangku' }

export default async function NotesPage() {
  const user = await getSessionUser()
  if (!user) redirect('/login')

  return (
    <AppLayout userEmail={user.email ?? ''}>
      <NotesClient />
    </AppLayout>
  )
}
