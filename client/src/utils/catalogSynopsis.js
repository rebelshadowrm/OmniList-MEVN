// Both catalog surfaces render the resulting text with Vue interpolation.
export function catalogSynopsis(value) {
  return String(value ?? '').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:i|b|em|strong|p|a|span)(?:\s[^>]*)?>/gi, '')
    .replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
}
