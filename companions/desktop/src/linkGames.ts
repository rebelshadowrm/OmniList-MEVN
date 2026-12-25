export type Choice = {
  id: string
  title: string
  creator?: string
  reason: string
  entity?: string
  installation?: string
  evidence?: string
}
export type Copy = {
  installation: string
  path: string
  title: string
  version?: string
  confirmed: boolean
  current: boolean
  editable: boolean
  evidence: string
  choices: Choice[]
  source?: string
  reason: string
  creator?: string
}
export type CatalogResult = {
  id: string
  workState?: string
  title: { userPreferred: string }
  sources?: {
    source: string
    externalId: string
    url?: string
    lastSuccessAt?: string
    metadata?: { threadId?: string; threadUrl?: string; developer?: string; title?: string }
  }[]
}
// Normal game-search pages carry F95 links in their archived source
// snapshots. They can lack the externalRefs used by LocalGen exports.
export function searchChoices(results: CatalogResult[]): Choice[] {
  const matches: Choice[]=[]
  for (const page of results) {
    if (page.workState!=="identified") continue
    for (const source of page.sources ?? []) {
      const id=source.externalId
      if (source.source!=="F95" || !source.lastSuccessAt || !/^[1-9]\d{0,14}$/.test(id) ||
          source.metadata?.threadId!==id || !source.metadata.title?.trim() ||
          source.url!=="https://f95zone.to/threads/"+id+"/" || source.metadata.threadUrl!==source.url) continue
      matches.push({title:page.title.userPreferred,id,entity:page.id,creator:source.metadata.developer,reason:"catalog_search"})
    }
  }
  return matches
}
export type LinkRow = {
  media: string
  title: string
  thread?: string
  references: string[]
  installs: Copy[]
  copies: number
  installed: (string | null)[]
  playedVersion?: string
  latest?: string
  rating?: number
  sessions: number
  evidence: string[]
  entity?: string
  catalogTitle?: string
  creator?: string
  tracking?: string
  legacyPage?: boolean
  needsDetails?: boolean
  savePlayed?: boolean
  localStatus?: string
  accountInstalled?: string
  accountPlayed?: string
  accountRating?: number
  status?: string
  visibility?: string
  pageState?: string
  missing?: string[]
  hold: string
  linked?: boolean
  unlinked?: boolean
  ready?: boolean
  identify?: boolean
  metadata?: boolean
  unknown?: boolean
  deferred?: boolean
  retryable?: boolean
  retryAt?: number
  lastAttempt?: string
  saveOnly: boolean
  approval?: string
}
export const filters = {
  linked: "Account match",
  unlinked: "No match recorded",
  ready: "Ready to link",
  identify: "Needs identification",
  metadata: "Page, ID or history gaps",
}
export type Filter = keyof typeof filters | "all" | "deferred" | "saveOnly" | "unknown"
export type LinkView = {
  known: boolean
  checkedAt: number
  rows: LinkRow[]
  counts: Record<Exclude<Filter,"all"> | "total" | "copies",number>
  inventory?: { count: number; complete: boolean; capturedAt: string }
  retryAt?: number
}
export type Reviewed = {
  approval: string
  games: number
  copies: number
  suggestions: number
  held: number
  rows: {
    installation: string
    thread: string
    local: string
    title: string
    creator: string
    state: "confirm" | "suggest" | "held"
    message: string
  }[]
}
export function filteredLinks(rows: LinkRow[], filter: Filter, search: string) {
  const query = search.trim().toLocaleLowerCase()
  return rows.filter(row => (filter === "all" || row[filter]) && (!query ||
    [row.title,row.thread,row.catalogTitle,row.creator,...row.references,
      ...row.installs.flatMap(i => [i.title,i.creator,...i.choices.flatMap(c => [c.id,c.title])])]
    .some(text => text?.toLocaleLowerCase().includes(query))))
}
export function groupLinks(rows: LinkRow[]) {
  // Public pages cost no external lookup. Do them first so a provider pause
  // cannot prevent work that can already be verified against the Website.
  const approved = rows.filter(row => row.ready && row.approval)
  const chunks: LinkRow[][] = []
  for (const create of [false,true]) {
    const batch = approved.filter(row => (row.pageState === "missing") === create)
    const size = create ? 3 : 25
    for (let i=0; i<batch.length; i+=size) chunks.push(batch.slice(i,i+size))
  }
  return chunks
}
export function status(value?: string) {
  if (value === "planning") return "Plan to play"
  if (value === "caught-up") return "Caught up"
  if (value === "on-hold") return "On hold"
  return value ? value.slice(0,1).toUpperCase()+value.slice(1) : "Tracked"
}
export function describeChoice(value: string) {
  const labels: Record<string,string> = {
    catalog_title_creator: "Package title and creator",
    catalog_package_title: "Package and provider titles",
    file_title_match: "Saved title suggestion",
    filename_match: "Filename suggestion",
    bundled_thread: "Bundled reference",
    catalog_search: "Catalog search",
  }
  return labels[value] || "Thread suggestion"
}
