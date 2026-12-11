// Picks the catalog data source automatically: the local media library while
// running `npm run dev` (import.meta.env.DEV), TMDB everywhere else (production
// builds, including the Vercel deployment). import.meta.env.DEV is inlined by Vite
// at build time, so production bundles never execute the local-catalog code path.
// The one exception is the Android TV build (`__FLICK_LOCAL__`, FLICK_TV_BUILD=1 in
// astro.config.mjs), served from the PC by scripts/tv-server.mjs, never deployed.
import { useTMDB } from "@/lib/use-tmdb"
import { useLocalCatalog } from "@/lib/use-local-catalog"
import type { TMDbState } from "@/lib/use-tmdb"

export function useCatalog(): TMDbState {
  if (import.meta.env.DEV || __FLICK_LOCAL__) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useLocalCatalog()
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useTMDB()
}
