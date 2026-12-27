// node --test scripts/title-details.test.mjs
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { handleTitles, parseTitles } from "./title-details.mjs"

async function ask(body, load, path = "/api/titles?language=es-MX&videos=es-MX,es,en,null") {
  const server = createServer((req, res) => handleTitles(req, res, () => { res.statusCode = 404; res.end() }, load))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", body })
    return { status: response.status, body: response.ok ? await response.json() : null }
  } finally {
    server.close()
  }
}

test("only lists of titles", () => {
  assert.deepEqual(parseTitles('[["movie",1],["tv",2]]'), [["movie", 1], ["tv", 2]])
  for (const bad of ["", "{}", '[["movie","1"]]', '[["person",1]]', '[["movie",-1]]', '["movie"]']) assert.equal(parseTitles(bad), null)
})

test("in the same order, null where TMDB didn't answer, asked once", async () => {
  let asked = 0
  const load = async (type, id) => { asked++; return id === 12 ? null : { type, id } }
  const body = JSON.stringify([["movie", 11], ["movie", 12], ["tv", 13]])
  const first = await ask(body, load)
  assert.deepEqual(first.body, [{ type: "movie", id: 11 }, null, { type: "tv", id: 13 }])
  assert.equal(asked, 3)
  await ask(body, load)
  assert.equal(asked, 4) // only the one missing
})

test("anything else is refused", async () => {
  assert.equal((await ask("nope")).status, 400)
  assert.equal((await ask("[]", null, "/api/titles?language=../x&videos=es")).status, 400)
  assert.equal((await ask("[]", null, "/api/other")).status, 404)
})
