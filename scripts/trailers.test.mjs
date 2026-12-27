import assert from "node:assert/strict"
import { test } from "node:test"
import { pickTrailer, videoLanguages } from "../src/lib/trailers.ts"

const video = (key, language, country, name = "Trailer", more = {}) => ({
  key, name, site: "YouTube", type: "Trailer", official: true, iso_639_1: language, iso_3166_1: country, ...more,
})
const picked = (videos, locale = "es-MX") => pickTrailer(videos, locale)?.key ?? null
const EN = video("en", "en", "US", "Official Trailer")
const SPAIN = video("spain", "es", "ES", "Tráiler Oficial en Español")

test("pide el español de México por su nombre", () => {
  assert.equal(videoLanguages("es-MX"), "es-MX,es,en,null")
  assert.equal(videoLanguages("en-US"), "en-US,en,null")
})

test("el doblado latino gana, venga en el orden que venga", () => {
  for (const name of ["Tráiler Oficial [Doblado]", "WERWULF – Tráiler Oficial (DOB)", "Tráiler Español Latino"]) {
    const dubbed = video("dubbed", "es", "MX", name)
    const subtitled = video("sub", "es", "MX", "Tráiler Oficial (SUB)")
    const plain = video("plain", "es", "MX", "Tráiler Oficial")
    assert.equal(picked([EN, SPAIN, subtitled, plain, dubbed]), "dubbed", name)
    assert.equal(picked([dubbed, plain, subtitled, SPAIN, EN]), "dubbed", name)
    assert.equal(picked([subtitled, plain]), "plain")
  }
})

test("sin latino: el de España, y si no el inglés", () => {
  assert.equal(picked([EN, video("sub", "es", "MX", "Tráiler [Subtitulado]"), SPAIN]), "sub")
  assert.equal(picked([EN, SPAIN]), "spain")
  assert.equal(picked([video("ja", "ja", "JP"), EN]), "en")
  assert.equal(picked([]), null)
  assert.equal(picked(undefined), null)
})

test("a igualdad, el oficial y luego el más nuevo; nunca un avance corto ni otro sitio", () => {
  assert.equal(picked([video("fan", "es", "MX", "Doblado", { official: false }), video("new", "es", "MX", "Doblado"), video("old", "es", "MX", "Doblado")]), "new")
  assert.equal(picked([video("teaser", "es", "MX", "Doblado", { type: "Teaser" }), video("vimeo", "es", "MX", "Doblado", { site: "Vimeo" }), EN]), "en")
})

test("los demás idiomas siguen viendo el suyo", () => {
  assert.equal(picked([EN, SPAIN, video("fr", "fr", "FR")], "fr-FR"), "fr")
  assert.equal(picked([SPAIN, EN], "en-US"), "en")
})
