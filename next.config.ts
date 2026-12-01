import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  images: {
    formats: ['image/webp', 'image/avif'],
  },
  poweredByHeader: false,
  experimental: {
    // Keep the router cache of dynamic (authed) pages for 5 minutes so
    // switching between features re-uses the already-prefetched page instead
    // of re-rendering on the server on every tap. Every mutation calls
    // revalidatePath, which evicts the affected routes, so saved data does not
    // go stale — only untouched pages stay cached.
    staleTimes: { dynamic: 300, static: 300 },
  },
}

export default nextConfig
