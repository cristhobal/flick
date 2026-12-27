// The white ring and the shadow of the focused poster, for one row (or grid) of
// TvPosters: put it first inside the container marked `data-tv-halo-host`. tv.ts moves
// it to the card under the remote and grows it with the poster (raiseHalo). Order
// matters there: the ring, then the two shadows that take turns.
export default function TvHalo() {
  return (
    <div aria-hidden data-tv-halo="" className="tv-halo">
      <i className="tv-halo-ring" />
      <i className="tv-halo-shadow" />
      <i className="tv-halo-shadow" />
    </div>
  )
}
