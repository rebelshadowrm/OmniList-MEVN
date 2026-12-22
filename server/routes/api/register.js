const express = require('express')
const bcrypt = require('bcrypt')
const {randomBytes} = require('node:crypto')
const validator = require('validator').default
const UserModel = require('../../models/user/user')

const {sessionIdentity} = require('../../utils/accountResponses')
const router = express.Router()

router.post('/', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
        const {email: suppliedEmail, password, username = '', firstName, lastName} = req.body ?? {}
        const email = typeof suppliedEmail === 'string' ? suppliedEmail.trim().toLowerCase() : ''
        if (email.length > 254 || !validator.isEmail(email)) return res.status(400).send('Enter a valid email address')
        if (typeof password !== 'string' || password.trim().length < 8 || Buffer.byteLength(password) > 72) {
            return res.status(400).send('Use a password of at least 8 characters and at most 72 UTF-8 bytes')
        }
        const requestedName = typeof username === 'string' ? username.trim().toLowerCase() : null
        if (requestedName === null || (requestedName && !/^[a-z\d._-]{1,48}$/.test(requestedName))) {
            return res.status(400).send('Use up to 48 letters, numbers, periods, underscores, or hyphens for the username')
        }
        if ([firstName, lastName].some(name => name !== undefined && (typeof name !== 'string' || name.length > 100))) {
            return res.status(400).send('Names can contain up to 100 characters')
        }
        if (await UserModel.exists({email})) return res.status(422).send('Email exists')
        let userName = requestedName || email.split('@')[0].replace(/[^a-z\d._-]+/g, '-').slice(0, 40)
        if (await UserModel.exists({userName})) {
            if (requestedName) return res.status(409).send('Username exists')
            userName += '-' + randomBytes(3).toString('hex')
        }
        const user = await UserModel.create({
            userName, password: await bcrypt.hash(password, 10), firstName, lastName, email,
        })
        res.status(201).send(sessionIdentity(user))
    } catch(err) {
        if (err.code === 11000) return res.status(409).send('Account already exists')
        res.status(400).send('Unable to register account')
    }
})

module.exports = router
