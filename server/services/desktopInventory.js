const Device = require('../models/companionDevice')
const {ApiError,invalid,shape,string,array,tracking} = require('../utils/companionInput')

const maxAge = 5 * 60 * 1000
const active = (owner,sessionVersion) => ({owner,sessionVersion,clientId:'omnilist-desktop',
    state:'active',expiresAt:{$gt:new Date()}})

function timestamp(value) {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString() !== value) invalid('inventory timestamp')
    return value
}
function externalId(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value)) invalid('F95 thread ID')
    return value
}
function version(value) {
    const v = string(value,80,'version')
    if (/[\\/:@<>?#]|(?:www\.|\b(?:token|secret|cookie|password|key|auth|bearer)\b)/i.test(v)) invalid('version')
    return tracking({lastPlayedVersion:{value:v}}).lastPlayedVersion.value
}
function record(value) {
    const row = shape(value,['externalId','installed','played','saveOnly','ambiguous',
        'version','playedVersion','playedAt','playedStatus'],'inventory record')
    const {installed,played,saveOnly,ambiguous} = row
    if ([installed,played,saveOnly,ambiguous].some(flag => typeof flag !== 'boolean') ||
        installed && saveOnly || !installed && row.version !== undefined ||
        row.playedStatus !== undefined && (!played || !['playing','completed','on-hold','dropped'].includes(row.playedStatus)) ||
        !played && row.playedVersion !== undefined || !row.playedVersion && row.playedAt !== undefined) invalid('inventory evidence')
    return {externalId:externalId(row.externalId),installed,played,saveOnly,ambiguous,
        ...(row.version !== undefined && {version:version(row.version)}),
        ...(row.playedStatus !== undefined && {playedStatus:row.playedStatus}),
        ...(row.playedVersion !== undefined && {playedVersion:version(row.playedVersion)}),
        ...(row.playedAt !== undefined && {playedAt:timestamp(row.playedAt)})}
}
async function publish(ownerId,id,sessionVersion,body) {
    const {revision,capturedAt,complete,records:input} = shape(body,['revision','capturedAt','complete','records'],'inventory')
    const time = Date.parse(timestamp(capturedAt))
    if (revision !== 1 || typeof complete !== 'boolean' || time < Date.now()-maxAge || time > Date.now()+60000) invalid('current inventory')
    const records = array(input,2000,record,'inventory records')
    if (new Set(records.map(row => row.externalId)).size !== records.length ||
        records.some(row => row.playedAt && row.playedAt > capturedAt)) invalid('distinct current records')
    // The snapshot lives on its originating device. Its TTL, revocation and
    // account-session fences apply without a separate background cleanup job.
    const result = await Device.updateOne({...active(ownerId,sessionVersion),_id:id,
        $or:[{desktopInventory:{$exists:false}},{'desktopInventory.capturedAt':{$lte:capturedAt}}]},
    {$set:{desktopInventory:{revision,capturedAt,complete,records,receivedAt:new Date()}}})
    if (!result.matchedCount) throw new ApiError(409,'stale_inventory','Desktop snapshot superseded or device disconnected')
    return {revision,ownerId,count:records.length,capturedAt}
}

async function read(ownerId,sessionVersion) {
    const devices = await Device.find(active(ownerId,sessionVersion)).select('_id +desktopInventory').limit(2).lean()
    const unknown = reason => ({revision:1,ownerId,complete:false,records:[],reason})
    if (devices.length > 1) return unknown('multiple-desktops')
    const snapshot = devices[0]?.desktopInventory
    if (!snapshot) return unknown('not-connected')
    const {capturedAt,receivedAt,complete,records} = snapshot
    const validUntil = Math.min(+receivedAt,Date.parse(capturedAt)) + maxAge
    if (!(validUntil > Date.now())) return unknown('stale')
    return {revision:1,ownerId,capturedAt,validUntil:new Date(validUntil).toISOString(),complete,records}
}
module.exports = {publish,read,externalId}
