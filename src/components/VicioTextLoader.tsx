import { VicioWordmark } from "@/components/VicioLogo"

export default function VicioTextLoader() {
  return (
    <div className="flex flex-col items-center animate-fade-in" aria-label="Cargando Vicio" role="status">
      <VicioWordmark className="h-14 w-auto animate-letter-pulse text-white" />
      <span className="mt-5 h-px w-20 bg-white/70 animate-underline-sweep" />
    </div>
  )
}
