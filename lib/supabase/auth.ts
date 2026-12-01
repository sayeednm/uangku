import { cache } from 'react'
import { createClient } from './server'

export interface SessionUser {
  id: string
  email: string
}

/**
 * Resolve the signed-in user for a server component.
 *
 * Tries `getClaims()` first: with asymmetric signing keys it verifies the JWT
 * locally (WebCrypto, JWKS cached) instead of asking the Auth server on every
 * page render — that network round-trip was pure latency on every navigation.
 * Falls back to `getUser()` when claims cannot be verified (symmetric keys,
 * expired session, no WebCrypto), so behaviour is unchanged in those cases.
 *
 * `cache()` dedupes repeated calls inside the same render.
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const supabase = await createClient()

  try {
    const { data, error } = await supabase.auth.getClaims()
    const claims = data?.claims as { sub?: string; email?: string } | undefined
    if (!error && claims?.sub) {
      return { id: claims.sub, email: claims.email ?? '' }
    }
  } catch {
    // Verification unavailable — verify with the Auth server below.
  }

  const { data: { user } } = await supabase.auth.getUser()
  return user ? { id: user.id, email: user.email ?? '' } : null
})
