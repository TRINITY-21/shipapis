// Makes public/favicon.ico from the site mark (the FAVICON drawing in src/ui/lib/constants.ts).
//
// Pages link the mark as an inline SVG, so browsers showing a page never asked for /favicon.ico. But
// link previewers, feed readers, search engines and a browser showing /sitemap.xml or a JSON file do,
// about a thousand times a day, and with no such file each request ran the Worker, loaded the catalog
// and rendered the full HTML error page. A file in public/ is served by Cloudflare without running
// the Worker at all.
//
//   node scripts/favicon.mjs        (needs Google Chrome, as scripts/og.mjs does)
import { readFileSync, writeFileSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

const SIZES = [16, 32]
const constants = readFileSync(new URL('../src/ui/lib/constants.ts', import.meta.url), 'utf8')
const svg = constants.match(/export const FAVICON[\s\S]*?(<svg[\s\S]*?<\/svg>)/)?.[1]
if (!svg) throw new Error('the FAVICON drawing was not found in src/ui/lib/constants.ts')

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
})
const pngs = []
try {
  for (const size of SIZES) {
    const page = await browser.newPage()
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 })
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    )
    pngs.push(Buffer.from(await page.screenshot({ type: 'png', omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } })))
    await page.close()
  }
} finally {
  await browser.close()
}

// An .ico is a small directory followed by the images; PNG images are allowed inside it.
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // 1 = icon
header.writeUInt16LE(pngs.length, 4)
let offset = 6 + 16 * pngs.length
const entries = pngs.map((png, i) => {
  const e = Buffer.alloc(16)
  e.writeUInt8(SIZES[i], 0) // width
  e.writeUInt8(SIZES[i], 1) // height
  e.writeUInt8(0, 2) // no palette
  e.writeUInt8(0, 3) // reserved
  e.writeUInt16LE(1, 4) // colour planes
  e.writeUInt16LE(32, 6) // bits per pixel
  e.writeUInt32LE(png.length, 8)
  e.writeUInt32LE(offset, 12)
  offset += png.length
  return e
})
const out = new URL('../public/favicon.ico', import.meta.url)
writeFileSync(out, Buffer.concat([header, ...entries, ...pngs]))
console.log(`wrote ${out.pathname}: ${SIZES.join(' and ')} px, ${offset} bytes`)
