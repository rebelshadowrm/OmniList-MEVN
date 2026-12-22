const {createHmac} = require('node:crypto')

// A companion JWT must also be rejected by the previous website release during rollback.
module.exports = () => createHmac('sha256', process.env.ACCESS_TOKEN_SECRET)
    .update('OmniList companion access v1').digest()
