// VICIO, the TV app's name (src/assets/vicio/logo-v-completotodaslasletras.svg),
// split in its letters: the V on its own is the isotype (logo-v-sola.svg).
const LETTERS = [
  "M 158,254 L 314,254 L 403,414 L 505,254 L 646,254 L 396,645 L 212,360 L 366,434 L 190,293 Z",
  "M 657,297 L 771,247 L 772,592 L 657,641 L 657,363 L 745,420 L 648,320 L 657,320 Z",
  "M 894,254 L 1142,254 L 1033,380 L 1040,350 L 939,350 L 913,376 L 913,508 L 934,534 L 1142,518 L 1033,629 L 869,629 L 803,562 L 803,422 L 894,474 L 794,379 L 806,379 L 806,342 Z",
  "M 1154,297 L 1268,249 L 1268,592 L 1154,640 L 1154,362 L 1242,419 L 1144,320 L 1154,320 Z",
  "M 1380,254 L 1552,254 L 1628,331 L 1628,449 L 1538,508 L 1537,372 L 1510,343 L 1418,343 L 1389,372 L 1389,515 L 1419,545 L 1507,545 L 1524,530 L 1628,478 L 1628,560 L 1555,633 L 1371,633 L 1298,558 L 1299,333 Z",
]

/**
 * The wordmark, cropped to its letters. `restClassName` goes on I-C-I-O, so a
 * place with little room can show the V alone and the rest when it opens.
 */
export function VicioWordmark({ className, restClassName }: { className?: string; restClassName?: string }) {
  return (
    <svg viewBox="150 240 1486 409" className={className} role="img" aria-label="Vicio">
      <path fill="currentColor" d={LETTERS[0]} />
      <g className={restClassName}>
        {LETTERS.slice(1).map((d) => (
          <path key={d} fill="currentColor" d={d} />
        ))}
      </g>
    </svg>
  )
}
