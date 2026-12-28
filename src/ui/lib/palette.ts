import { catApis } from '../../data/catalog'
import { categoryBySlug } from '../../data/seed'
import { apiLogoHost } from './api-logo'

/** The slim list the ⌘K palette searches, served as /data/search-index.json and fetched by app.js the
 *  first time search is used. It used to be embedded in every page (132 KB at 1,059 APIs, rebuilt per
 *  request); at catalog scale that was most of every page's bytes and a good part of its CPU. */
export function buildApiIndex(): string {
  return JSON.stringify(
    catApis().map((a) => ({
      slug: a.slug,
      name: a.name,
      emoji: a.emoji,
      iconHost: apiLogoHost(a),
      category: categoryBySlug.get(a.category)!.name,
      health: a.healthScore < 0 ? null : a.healthScore,
    })),
  )
}
