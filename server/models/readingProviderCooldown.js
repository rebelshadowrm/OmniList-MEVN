const {Schema, model} = require('mongoose')

const schema = new Schema({_id:String, state:String, until:Date}, {collection:'companionReadingProviderCooldowns'})

module.exports = model('CompanionReadingProviderCooldown', schema)
