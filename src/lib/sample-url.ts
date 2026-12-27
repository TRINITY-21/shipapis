// Joins a submitter's sample endpoint onto the API's base URL.
//
// People paste three shapes into the "sample endpoint" box: a path ("/forecast?x=1"), a path without
// its leading slash, or the whole URL. A whole URL under the base is cut back to its path; a whole URL
// somewhere else is kept as it is, because gluing it onto the base would make an address that does
// not exist.
//
// (Rebuilt on 2026-12-26 from the script that was live since 2026-09-28: the change had been deployed
// but never pushed. The live bundle is not minified, so the logic is word for word.)
export function joinSampleUrl(baseUrl: string, sample: string): { path: string; url: string } {
  const base = baseUrl.replace(/\/+$/, '')
  let raw = sample.trim()
  if (/^https?:\/\//i.test(raw)) {
    if (raw === base || raw.startsWith(`${base}/`)) raw = raw.slice(base.length) || '/'
    else return { path: raw, url: raw }
  }
  const path = raw.startsWith('/') ? raw : `/${raw}`
  return { path, url: `${base}${path}` }
}
