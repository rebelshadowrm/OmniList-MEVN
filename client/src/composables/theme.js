import {computed} from 'vue'
import {DEFAULT_THEME} from '../config/homePreferences'
import {pinia} from '../stores/pinia'
import {useThemeStore} from '../stores/themeStore'

const MAX_CHROMA = .24

const PALETTE_MODES = {
    original: {secondary: 90, accent: 270},
    true: {secondary: 180, accent: 30},
    split: {secondary: 150, accent: 210},
    triadic: {secondary: 120, accent: 240},
}

const COLOR_CHANNELS = {primaryColor: 'primary', secondaryColor: 'secondary', accentColor: 'accent'}

function canUseStorage() {
    return typeof window !== 'undefined' && typeof localStorage !== 'undefined'
}

function clearThemeVariables() {
    const style = typeof document !== 'undefined' && document.documentElement?.style
    if (!style) return
    style.removeProperty('--clr-secondary-offset')
    style.removeProperty('--clr-accent-offset')
    for (const channel of Object.values(COLOR_CHANNELS)) {
        style.removeProperty('--clr-' + channel + '-h')
        style.removeProperty('--clr-' + channel + '-c')
        style.removeProperty('--clr-' + channel + '-s')
    }
}

function hasTheme(value) {
    return !!value && (value.colorControls != null || value.mode != null || value.paletteMode != null
        || Object.keys(COLOR_CHANNELS).some(key => typeof value[key] === 'string'))
}

function normalizeTheme(colors, fallback) {
    const source = hasTheme(colors) ? colors : fallback
    const mode = source?.mode === 'advanced' ? 'advanced' : 'basic'
    const paletteMode = Object.hasOwn(PALETTE_MODES, source?.paletteMode) ? source.paletteMode : DEFAULT_THEME.paletteMode
    const colorControls = {}
    const hasNumericTheme = validColorControls(source?.colorControls?.primaryColor)
    for (const key of Object.keys(COLOR_CHANNELS)) {
        if (key !== 'primaryColor' && mode === 'basic') continue
        const color = hasNumericTheme ? source.colorControls[key] : readLegacyColor(source, key)
        if (validColorControls(color)) colorControls[key] = {hue: color.hue, chroma: color.chroma}
    }
    colorControls.primaryColor ??= {...DEFAULT_THEME.colorControls.primaryColor}
    return {mode, paletteMode, colorControls}
}

function validColorControls(color) {
    return Number.isInteger(color?.hue) && color.hue >= 0 && color.hue < 360
        && typeof color.chroma === 'number' && color.chroma >= 0 && color.chroma <= MAX_CHROMA
}

function readLegacyColor(theme, key) {
    // The original built-in default was replaced with teal. Keep that legacy read behavior.
    if (key === 'primaryColor' && theme?.mode === 'basic' && theme?.paletteMode === 'original'
        && theme.primaryColor?.trim?.().toLowerCase() === '#e85e30'
        && !theme.secondaryColor && !theme.accentColor) {
        return DEFAULT_THEME.colorControls.primaryColor
    }

    const rgb = parseHex(theme?.[key])
    if (!rgb) return null
    const [r, g, b] = rgb.map(srgbToLinear)
    const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b)
    const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b)
    const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b)
    const a = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s
    const blueYellow = .0259040371 * l + .7827717662 * m - .808675766 * s
    const hueDegrees = Math.atan2(blueYellow, a) * 180 / Math.PI
    const hue = ((Math.round(hueDegrees) % 360) + 360) % 360
    const chroma = +Math.min(Math.hypot(a, blueYellow), MAX_CHROMA).toFixed(3)
    return {hue, chroma}
}

function parseHex(hex) {
    if (typeof hex !== 'string') return null
    const value = hex.trim()
    if (/^#[0-9a-f]{3}$/i.test(value)) {
        return [...value.slice(1)].map(digit => parseInt(digit + digit, 16))
    }
    if (/^#[0-9a-f]{6}$/i.test(value)) {
        return [1, 3, 5].map(offset => parseInt(value.slice(offset, offset + 2), 16))
    }
    return null
}

function srgbToLinear(value) {
    const channel = value / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
}

function getLocalColors() {
    if (!canUseStorage()) return null
    try {
        return JSON.parse(localStorage.getItem('color'))
    } catch {
        return null
    }
}

export default function useTheme() {
    const store = useThemeStore(pinia)
    return {
        getTheme: () => computed(() => store.colors),
        getLocalColors,
        normalizeTheme,
        clearThemes: () => {
            clearThemeVariables()
            store.setThemeState(normalizeTheme())
            if (canUseStorage()) localStorage.removeItem('color')
        },
        setTheme: colors => {
            const theme = normalizeTheme(colors)
            store.setThemeState(theme)
            if (canUseStorage()) localStorage.setItem('color', JSON.stringify(theme))
        },
        applyTheme: (colors, fallback) => {
            const theme = normalizeTheme(colors, fallback)
            clearThemeVariables()
            store.setThemeState(theme)
            const style = typeof document !== 'undefined' && document.documentElement?.style
            if (!style) return theme

            const palette = PALETTE_MODES[theme.paletteMode]
            style.setProperty('--clr-secondary-offset', palette.secondary + 'deg')
            style.setProperty('--clr-accent-offset', palette.accent + 'deg')
            for (const [key, {hue, chroma}] of Object.entries(theme.colorControls)) {
                const channel = '--clr-' + COLOR_CHANNELS[key]
                style.setProperty(channel + '-h', hue + 'deg')
                style.setProperty(channel + '-c', chroma)
                style.setProperty(channel + '-s', Math.min(chroma * 520, 100).toFixed(1) + '%')
            }
            return theme
        },
    }
}
