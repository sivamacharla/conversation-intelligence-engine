export {
  generateDataset,
  GENERATOR_VERSION,
  SYNTHETIC_NOTICE,
  toCsv,
  toJsonl,
  toLabelsJsonl,
  toManifestJson,
  type Dataset,
  type Expected,
  type GenerateOptions,
  type InputRecord,
  type LabelRecord,
  type Manifest,
} from './synthetic/generate';
export { Rng } from './synthetic/prng';
export { PRODUCTS, TOPICS } from './synthetic/catalog';
