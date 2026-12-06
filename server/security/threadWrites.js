const authenticateToken = require('./authenticateToken')

const isModerator = req => ['ADMIN', 'MOD'].includes(req.user.user.role)
const actor = req => req.user.user._id
const isId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)
const reportOnly = (body, fields) => body.flagged === true && Object.keys(body).every(key => fields.includes(key) || key === 'flagged')
const publicMember = 'userName img imgAlt role'

module.exports = function threadWrites(router, Model, parentField) {
    router.put('/:id', authenticateToken, async (req, res) => {
        if (!isId(req.params.id)) return res.sendStatus(400)
        const body = req.body ?? {}
        const moderator = isModerator(req)
        const reporting = reportOnly(body, [])
        const allowed = moderator ? ['title', 'body', 'flagged', 'suspended'] : ['title', 'body', 'flagged']
        const patch = Object.fromEntries(allowed.filter(key => body[key] !== undefined).map(key => [key, body[key]]))
        const filter = {_id: req.params.id, ...(!moderator && !reporting && {user: actor(req)})}
        const action = await Model.updateOne(filter, {$set: {...patch, updatedAt: new Date()}}, {runValidators: true})
        res.sendStatus(action.matchedCount ? 200 : 404)
    })
    router.delete('/:id', authenticateToken, async (req, res) => {
        if (!isId(req.params.id)) return res.sendStatus(400)
        const action = await Model.deleteOne({_id: req.params.id, ...(!isModerator(req) && {user: actor(req)})})
        res.sendStatus(action.deletedCount ? 204 : 404)
    })
    router.post('/comment/add', authenticateToken, async (req, res) => {
        if (!isId(req.body?.[parentField]) || typeof req.body.comment !== 'string' || !req.body.comment.trim()) return res.sendStatus(400)
        const thread = await Model.findByIdAndUpdate(req.body[parentField],
            {$push: {comments: {comment: {user: actor(req), comment: req.body.comment}}}, $set: {updatedAt: new Date()}},
            {new: true, runValidators: true}).populate('user', publicMember).populate('comments.comment.user', publicMember)
        if (!thread) return res.sendStatus(404)
        res.status(201).json(thread)
    })
    router.delete('/comment/delete', authenticateToken, async (req, res) => {
        const parent = req.body?.[parentField], comment = req.body?.commentId
        if (!isId(parent) || !isId(comment)) return res.sendStatus(400)
        const match = {_id: comment, ...(!isModerator(req) && {'comment.user': actor(req)})}
        const action = await Model.updateOne({_id: parent, comments: {$elemMatch: match}}, {$pull: {comments: match}})
        res.sendStatus(action.modifiedCount ? 204 : 404)
    })
    router.put('/comment/update', authenticateToken, async (req, res) => {
        const body = req.body ?? {}
        if (!isId(body[parentField]) || !isId(body.commentId)) return res.sendStatus(400)
        const moderator = isModerator(req)
        const reporting = reportOnly(body, [parentField, 'commentId'])
        const allowed = moderator ? ['comment', 'flagged', 'suspended'] : ['comment', 'flagged']
        const patch = Object.fromEntries(allowed.filter(key => body[key] !== undefined).map(key => ['comments.$.comment.' + key, body[key]]))
        const match = {_id: body.commentId, ...(!moderator && !reporting && {'comment.user': actor(req)})}
        const action = await Model.updateOne({_id: body[parentField], comments: {$elemMatch: match}},
            {$set: {...patch, updatedAt: new Date()}}, {runValidators: true})
        res.sendStatus(action.matchedCount ? 200 : 404)
    })
}
