import productCss from './page/assets/css/product.css'
import lockupSvg from './page/assets/aeron-lockup.svg'

export type StaticAsset = { readonly body: string; readonly type: string }

/**
 * The two files this page cannot render without, bundled into the Worker and
 * served same-origin. They are copies of the shared site styling: this repo
 * stands alone, so it carries its own rather than reaching into a sibling.
 */
export const ASSETS: Readonly<Record<string, StaticAsset>> = {
  '/assets/css/product.css': { body: productCss, type: 'text/css; charset=utf-8' },
  '/assets/aeron-lockup.svg': { body: lockupSvg, type: 'image/svg+xml' },
}
