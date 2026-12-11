import { useSyncExternalStore } from "react"
import { VicioWordmark } from "@/components/VicioLogo"
import { isVicioApp } from "@/lib/tv"

const noop = () => () => {}

export default function FlickTextLoader() {
  // VICIO's apps are VICIO; the website stays Flick.
  const vicio = useSyncExternalStore(noop, isVicioApp, () => false)
  if (vicio) {
    return (
      <div className="flex flex-col items-center animate-fade-in" aria-label="Cargando Vicio" role="status">
        <VicioWordmark className="h-14 w-auto animate-letter-pulse text-white" />
        <span className="mt-5 h-px w-20 bg-white/70 animate-underline-sweep" />
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center animate-fade-in" aria-label="Cargando Flick" role="status">
      <div className="flex items-baseline overflow-hidden text-5xl font-bold tracking-tighter text-white sm:text-6xl">
        {"flick".split("").map((letter, index) => (
          <span
            key={`${letter}-${index}`}
            className="inline-block animate-letter-pulse"
            style={{ animationDelay: `${index * 90}ms` }}
          >
            {letter}
          </span>
        ))}
      </div>
      <span className="mt-3 h-px w-20 bg-white/70 animate-underline-sweep" />
    </div>
  )
}
