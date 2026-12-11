// `pnpm android:web`: builds the TMDB UI and copies it into the Android TV
// app (android/app/src/main/assets/web), which serves it when the PC isn't
// running `pnpm dev:host`.
import { cpSync, existsSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"

const dist = fileURLToPath(new URL("../dist", import.meta.url))
const target = fileURLToPath(new URL("../android/app/src/main/assets/web", import.meta.url))

if (!existsSync(dist)) throw new Error("dist/ is missing: run `astro build` first")
rmSync(target, { recursive: true, force: true })
cpSync(dist, target, { recursive: true })
console.log(`Copied ${dist} -> ${target}`)
