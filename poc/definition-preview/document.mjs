import { createPreview } from './index.mjs'

// The host supplies mdxld.parse and mdxe/gherkin.compileGherkin. Only values
// cross this boundary. No MDX evaluation, repository imports or deployment code.
export function prepareDocument(source, { uri, namespace, parse, compileGherkin }) {
  const { type, data, id } = parse(source)
  if (id !== undefined && (!namespace || id !== 'https://' + namespace)) {
    throw Error('Definition ID conflicts with bound namespace')
  }
  const kind = type === 'Business' ? 'business-as-code' : type === 'DigitalObject' ? 'digital-objects' : null
  if (!kind || Object.hasOwn(data, 'kind')) throw Error('Expected a Business or DigitalObject document')
  const contracts = compileGherkin(source, { uri })
  const runtime = createPreview({ ...data, kind })
  return { ...runtime, caseCount: contracts.cases.length }
}
