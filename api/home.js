// Vercel Function: the home page's TMDB answers, all in one (scripts/home-answers.mjs).
import { handleHome } from "../scripts/home-answers.mjs"

export const config = { maxDuration: 30 }

export default function handler(req, res) {
  return handleHome(req, res)
}
