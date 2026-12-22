import {describe, expect, it} from 'vitest'
import {DEFAULT_THEME} from '../../config/homePreferences'
import useTheme from '../theme.js'

describe('theme color controls', () => {
  const {normalizeTheme} = useTheme()

  it('uses numeric controls directly and ignores previously dual-written hex', () => {
    const theme = {
      mode: 'advanced', paletteMode: 'split',
      colorControls: {primaryColor: {hue: 359, chroma: .02375}, secondaryColor: {hue: 0, chroma: .24}},
    }
    expect(normalizeTheme(theme)).toEqual(theme)
    expect(normalizeTheme({...theme, primaryColor: '#8c8286', accentColor: '#00aaa2'})).toEqual(theme)
  })

  it('reads older hex-only themes without mutating the original', () => {
    const legacy = {mode: 'advanced', paletteMode: 'split', primaryColor: '#009e90', secondaryColor: '#d6a82f'}
    expect(normalizeTheme(legacy)).toEqual({
      mode: 'advanced', paletteMode: 'split',
      colorControls: {primaryColor: {hue: 184, chroma: .111}, secondaryColor: {hue: 86, chroma: .14}},
    })
    expect(legacy.primaryColor).toBe('#009e90')
    expect(normalizeTheme({...legacy, mode: 'basic', paletteMode: 'original', primaryColor: '#e85e30', secondaryColor: ''})).toEqual(DEFAULT_THEME)
  })

  it('keeps unset colors unset even when a local theme supplies additional colors', () => {
    const theme = {mode: 'advanced', paletteMode: 'split', colorControls: {primaryColor: {hue: 0, chroma: .02}}}
    const fallback = {...theme, colorControls: {...theme.colorControls, secondaryColor: {hue: 119, chroma: .13}}}
    expect(normalizeTheme(theme, fallback)).toEqual(theme)
    expect(normalizeTheme({}, fallback)).toEqual(fallback)
  })
})
