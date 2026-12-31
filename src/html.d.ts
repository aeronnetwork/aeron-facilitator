/** Wrangler's Text module rule turns bundled .html into a string import. */
declare module '*.html' {
  const content: string
  export default content
}
