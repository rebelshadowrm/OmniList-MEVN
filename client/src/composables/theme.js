import {computed} from 'vue'
import {PALETTE_MODES, COLOR_CHANNELS, normalizeTheme} from '../../../shared/themeControls.mjs'
import {pinia} from '../stores/pinia'
import {useThemeStore} from '../stores/themeStore'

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
