"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import HomePage from "@/components/HomePage"
import TvExitDialog from "@/components/TvExitDialog"
import { CastMiniBar } from "@/components/cast/CastControls"
import { I18nProvider } from "@/i18n/I18nProvider"
import { ScrollViewportProvider } from "@/lib/scroll-container"
import { installPreloadErrorRecovery } from "@/lib/lazy-with-reload"
import { installTV } from "@/lib/tv"
import { castReceiver } from "@/lib/cast/receiver"

// Registered at module scope so it's listening before any lazy-loaded page
// (MovieDetailPage, PlayerPage, ...) gets a chance to fail its dynamic import.
installPreloadErrorRecovery()
// Remote-control navigation inside the Flick TV app (no-op in browsers).
if (typeof window !== "undefined") {
  installTV()
  // VICIO Cast: the TV shows up on phones from the moment the app opens, not only in the player.
  castReceiver.begin()
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { message: string | null }> {
  state: { message: string | null } = { message: null }

  static getDerivedStateFromError(error: unknown) {
    return {
      message: error instanceof Error ? error.message : "La aplicacion no pudo cargar.",
    }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("Flick app error", error, info)
  }

  render() {
    if (this.state.message) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-4 text-center text-foreground">
          <div className="flex size-16 items-center justify-center rounded-full bg-neutral-900">
            <span className="text-2xl text-neutral-500">!</span>
          </div>
          <p className="max-w-xl text-sm text-neutral-400">{this.state.message}</p>
          <button
            onClick={() => window.location.reload()}
            className="cursor-pointer rounded-lg border border-neutral-800 px-4 py-2 text-sm text-neutral-300 hover:bg-neutral-900 hover:text-white"
          >
            Reintentar
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

export default function App() {
  return (
    <AppErrorBoundary>
      <I18nProvider>
        <ScrollViewportProvider>
          <HomePage />
          <TvExitDialog />
          {/* VICIO Cast on the phone: what the TV plays, while browsing. */}
          <CastMiniBar />
        </ScrollViewportProvider>
      </I18nProvider>
    </AppErrorBoundary>
  )
}
