// VICIO Cast — what travels between the phone app and the TV app, through the
// hub on the PC (scripts/cast-hub.mjs). Control and timing only: each player
// fetches its own media from the PC (the TV the file, the phone its audio track).
//
// Roles:
// - The TV is the playback authority: it owns the picture, and its position is
//   the reference. It reports `state` (position at a shared-clock instant) on
//   every change and once a second while playing.
// - The phone sends `cmd` (play, pause, seek…). The TV applies each one once, in
//   order (`seq`), acknowledges it, and the resulting state flows back. The TV's
//   own remote changes the same player, so its pauses and seeks reach the phone
//   the same way — there is a single source of truth, so no echo loops.
// - In "phone" mode the phone's audio follows the TV's position on the shared
//   clock (src/lib/cast/clock.ts on the TV, CastClock.kt on the phone).
//
// Times: `pos` in seconds of the title; `at` and `startAt` in milliseconds of
// the hub's clock.

export type CastMode = "phone" | "tv"

export interface CastMedia {
  /** The library file, as in /api/local-video/<path>. */
  path: string
  /** The page that plays it ("/watch/series/…/season-1/episode-2"). */
  watchPath: string
  contentId?: string
  seriesId?: string
  title?: string
  season?: number
  episode?: number
  duration?: number
  /** A wide picture of it (the episode's still, else the title's backdrop): the phone's remote shows it behind the controls. */
  image?: string
}

export type CastAction =
  | "play" // value: undefined; startAt: when to start, on the hub's clock
  | "pause" // value: position to stop at (optional)
  | "seek" // value: seconds
  | "rate" // value: playback rate
  | "audio" // value: audio track index
  | "subtitle" // value: subtitle index, or null for off
  | "mode" // value: CastMode; startAt: when the sound moves
  | "hold" // the phone's audio is not ready: hold the picture
  | "release" // it is: carry on at startAt
  | "load" // value: CastMedia — another title or episode, from `position`

export interface CastCommand {
  type: "cmd"
  session: string
  seq: number
  action: CastAction
  value?: unknown
  startAt?: number
  position?: number
}

export interface CastState {
  type: "state"
  session: string
  seq: number
  /** Position (s) the TV is showing at `at`. */
  pos: number
  /** Hub-clock ms when `pos` was read. */
  at: number
  playing: boolean
  rate: number
  /** The picture is waiting for data. */
  buffering: boolean
  /** Paused by the session (a seek or the phone's audio loading), not by a person: it resumes on `release`. */
  held: boolean
  ended: boolean
  mode: CastMode
  duration: number
  audioIndex: number
  subtitle: number | null
  contentId?: string
  media?: CastMedia
  /** Commands applied so far: the phone knows its last one landed. */
  lastSeq: number
}
