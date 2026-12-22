const {test} = require('node:test')
const assert = require('node:assert/strict')
const {numericProfileTheme, publicProfile, ownerAccount} = require('../utils/accountResponses')

const account = profileTheme => ({email: 'fixture@example.invalid', userPreferences: {themes: {profileTheme}}})
const responseTheme = response => response.userPreferences.themes.profileTheme
const hexTheme = {mode: 'advanced', paletteMode: 'split', primaryColor: '#009e90', secondaryColor: '#89aace', accentColor: ''}

test('theme saves and projections allowlist only numeric controls when available', () => {
    const oldWrite = {...hexTheme, extras: 'synthetic ignored field', colorControls: {
        primaryColor: {hue: 0, chroma: .02375, extras: 'synthetic ignored field'},
        secondaryColor: {hue: 359, chroma: .24},
        extras: {hue: 92, chroma: .02},
    }}
    const expected = {mode: 'advanced', paletteMode: 'split', colorControls: {
        primaryColor: {hue: 0, chroma: .02375},
        secondaryColor: {hue: 359, chroma: .24},
    }}
    assert.deepEqual(numericProfileTheme(oldWrite), expected)
    assert.deepEqual(responseTheme(publicProfile(account(oldWrite))), expected)
    assert.deepEqual(responseTheme(ownerAccount(account(expected))), expected)
    assert.ok(!Object.hasOwn(publicProfile(account(expected)), 'email'))
})

test('legacy hex-only records are readable and invalid new saves are rejected', () => {
    assert.deepEqual(responseTheme(publicProfile(account(hexTheme))), hexTheme)
    assert.equal(numericProfileTheme(hexTheme), null)
    for (const color of [{hue: 360, chroma: 0}, {hue: 359, chroma: '0.13'}, {hue: 359, chroma: NaN}]) {
        assert.equal(numericProfileTheme({...hexTheme, colorControls: {primaryColor: color}}), null)
    }
})
