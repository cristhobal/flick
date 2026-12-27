// How a series' seasons are found among TMDB's "episode groups". Shared by the page
// (tmdb.ts) and by what prepares the home page's answers for it (scripts/home-answers.mjs).

const EPISODE_GROUPS_TRIED = 5
// TV, production, story arc, DVD; the rest after them.
const TYPES = [7, 6, 5, 3]
const typePriority = (/** @type {number} */ type) => (TYPES.includes(type) ? TYPES.indexOf(type) : TYPES.length)

/**
 * The groups that split a series in more seasons than it has, the likeliest first.
 * @template {{ id: string, type: number, group_count: number, episode_count: number }} Group
 * @param {Group[] | undefined} groups
 * @param {number} expectedEpisodes 0: unknown
 * @param {number} currentSeasonCount
 * @returns {Group[]}
 */
export function seasonGroups(groups, expectedEpisodes, currentSeasonCount) {
  const delta = (/** @type {Group} */ group) => (expectedEpisodes ? Math.abs(group.episode_count - expectedEpisodes) : 0)
  return (groups ?? [])
    .filter((group) => group.group_count > Math.max(1, currentSeasonCount))
    .sort((a, b) => delta(a) - delta(b) || typePriority(a.type) - typePriority(b.type) || b.group_count - a.group_count)
    .slice(0, EPISODE_GROUPS_TRIED)
}
