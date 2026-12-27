// node --test scripts/catalog-reuse.test.mjs
import assert from "node:assert/strict"
import { test } from "node:test"
import { catalogReuse } from "../src/lib/catalog-reuse.ts"

const url = (relPath) => `/v/${relPath}`
const file = (relPath, title, year = 0) => ({ id: relPath, relPath, title, year })
const logan = file("Logan.2017.mkv", "Logan.2017")
const duna = file("Duna (2021).mkv", "Duna", 2021)
const show = { id: "s", title: "Dark", year: 0, episodes: [file("s/e1.mkv", "1"), file("s/e2.mkv", "2")] }
const built = {
  library: JSON.stringify({ movies: [logan, duna], series: [show], animeMovies: [], animeSeries: [] }),
  movies: [{ id: "movie--5", tmdbId: -5, trailerUrl: url(logan.relPath) }, { id: "movie-1", tmdbId: 1, trailerUrl: url(duna.relPath) }],
  series: [{ id: "series-2", tmdbId: 2, seriesEpisodes: [{ trailerUrl: url("s/e1.mkv") }, { trailerUrl: url("s/e2.mkv") }] }],
  anime: [],
}

test("solo se pide lo que cambió", () => {
  const known = catalogReuse(built, url)
  assert.equal(known(duna).id, "movie-1")
  assert.equal(known(show).id, "series-2")
  // Renamed, moved, with a new episode, or never found: asked for.
  assert.equal(known(file("Logan Wolverine (2017).mkv", "Logan Wolverine", 2017)), undefined)
  assert.equal(known({ ...duna, title: "Dune" }), undefined)
  assert.equal(known({ ...show, episodes: [...show.episodes, file("s/e3.mkv", "3")] }), undefined)
  assert.equal(known(logan), undefined)
})

test("sin catálogo anterior, o ilegible, se pide todo", () => {
  assert.equal(catalogReuse(null, url)(duna), undefined)
  assert.equal(catalogReuse({ ...built, library: "{" }, url)(duna), undefined)
})
