import {describe, expect, it, vi} from 'vitest'
import {gzipSync} from 'node:zlib'
vi.mock('../../axiosInterceptor', () => ({axiosAuth: {}}))
import {readListFile} from '../ListTransferService'

describe('list uploads', () => {
  it('reads a plain UTF-8 list and a gzip XML export', async () => {
    const xml = '<myanimelist><anime>Test</anime></myanimelist>'
    expect(await readListFile(new File([xml], 'list.xml'))).toBe(xml)
    expect(await readListFile(new File([gzipSync(xml)], 'list.xml.gz'))).toBe(xml)
  })
  it('rejects files over the upload limit and bounded gzip expansion', async () => {
    await expect(readListFile(new File(['x'.repeat(5_000_001)], 'large.xml'))).rejects.toThrow('Maximum upload')
    await expect(readListFile(new File([gzipSync('x'.repeat(5_000_001))], 'large.xml.gz'))).rejects.toThrow('Extracted file')
  })
})
