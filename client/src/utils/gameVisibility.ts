export function includeAdultGames(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem('omni-games-include-adult') === 'true' }
  catch { return false }
}
