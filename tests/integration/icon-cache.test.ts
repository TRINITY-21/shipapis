// /icons/:host keeps each icon in the Worker's own cache (caches.default). A response read back from
// that cache has headers that cannot be changed, and the route returned it as it was — so the
// middleware that adds the security headers threw "Can't modify immutable headers" and the icon
// answered 500 on every cache hit (about 180 a day in production). Node's fetch() gives the same kind
// of read-only response, which is how the hit is reproduced here.
import { afterEach, describe, expect, it } from 'vitest'
import { req } from '../helpers/app'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const g = globalThis as { caches?: unknown }
afterEach(() => {
  delete g.caches
})

describe('GET /icons/:host, served from the cache', () => {
  it('answers 200 with the icon and the usual headers', async () => {
    let asked = ''
    g.caches = {
      default: {
        match: async (key: Request) => {
          asked = key.url
          return fetch(PNG) // read-only headers, as a cache hit has
        },
        put: async () => {},
      },
    }
    const res = await req('/icons/example.com?sz=32')
    expect(asked).toContain('example.com')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(50)
  })
})
