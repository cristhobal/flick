// node --test scripts/title-from-name.test.mjs
import assert from "node:assert/strict"
import { test } from "node:test"
import { titleFromName } from "./title-from-name.mjs"

const names = {
  "Logan Wolverine (2017)": ["Logan Wolverine", 2017],
  "Blade Runner 2049 (2017)": ["Blade Runner 2049", 2017],
  "Logan.Wolverine.2017.1080p-dual-lat": ["Logan Wolverine", 2017],
  "Logan_Wolverine_2017_1080p": ["Logan Wolverine", 2017],
  "Blade.Runner.2049.2017.2160p.UHD.BluRay.x265": ["Blade Runner 2049", 2017],
  "2001.A.Space.Odyssey.1968.1080p.BluRay": ["2001 A Space Odyssey", 1968],
  "1917.2019.1080p": ["1917", 2019],
  "1917.1080p.WEB-DL": ["1917", 0],
  "Dune Part Two (2024) [1080p] [Dual]": ["Dune Part Two", 2024],
  "Dune Part Two [2024] 4K HDR": ["Dune Part Two", 2024],
  "El padrino 1972 BDRip Latino": ["El padrino", 1972],
  "[Grupo] Your Name [BD 1080p]": ["Your Name", 0],
  // Nothing of a release's: as written.
  "Blade Runner 2049": ["Blade Runner 2049", 0],
  "1917": ["1917", 0],
  "Mr. Nobody": ["Mr. Nobody", 0],
  "Webcam": ["Webcam", 0],
  "Spider-Man: Un nuevo día": ["Spider-Man: Un nuevo día", 0],
  "1080p": ["1080p", 0],
}

for (const [name, [title, year]] of Object.entries(names)) {
  test(name, () => assert.deepEqual(titleFromName(name), { title, year }))
}
