import {axiosAuth} from '../axiosInterceptor'
const root = '/api/list-transfer'
export default {
  async preview(content, format, options) { return (await axiosAuth.post(`${root}/preview`, {content, format, ...options})).data },
  async resolve(id) { return (await axiosAuth.post(`${root}/${id}/resolve-mal`)).data },
  async map(id, row, externalId) { return (await axiosAuth.post(`${root}/${id}/map`, {row, externalId})).data },
  async apply(id, rows, mode) { return (await axiosAuth.post(`${root}/${id}/apply`, {rows, mode})).data },
  async download(format, template = false) {
    const path = `${root}/${template ? 'template' : 'export'}`
    const response = await axiosAuth.get(path, {params: {format}, responseType: 'blob'})
    const url = URL.createObjectURL(response.data)
    const link = document.createElement('a')
    link.href = url
    link.download = template ? 'omnilist-list-template.csv' : `omnilist-list.${format}`
    link.hidden = true
    document.body.append(link)
    try { link.click() } finally {
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 30_000)
    }
  },
}

export async function readListFile(file) {
  if (file.size > 5_000_000) throw new Error('Maximum upload size is 5 MB.')
  let stream = file.stream()
  if (file.name.toLowerCase().endsWith('.gz')) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Extract this gzip file first, then upload the XML.')
    stream = stream.pipeThrough(new DecompressionStream('gzip'))
  }
  const reader = stream.getReader(), chunks = []
  let size = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 5_000_000) { await reader.cancel(); throw new Error('Extracted file exceeds 5 MB.') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return new Blob(chunks).text()
}
