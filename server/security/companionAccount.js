const User = require('../models/user/user')
const {ApiError} = require('../utils/companionInput')

module.exports = async function companionAccount(req, res, next) {
    req.account ??= await User.findById(req.user.user._id).select('role status sessionVersion').lean()
    if (!req.account || (req.account.sessionVersion ?? 0) !== (req.user.sessionVersion ?? 0)) {
        throw new ApiError(401, 'unauthorized', 'Account session is no longer valid')
    }
    if ((req.account.status ?? 'OK') !== 'OK') throw new ApiError(403, 'forbidden', 'Account is unavailable')
    next()
}
