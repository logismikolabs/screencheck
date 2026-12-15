// PNG primitives live in pngtool (https://github.com/logismikolabs/pngtool),
// extracted in screencheck 0.1.1. Re-exported here so the public API and
// internal imports ('./image.js') keep working unchanged.
export {
  comparePngImages,
  decodePngBuffer,
  encodePng,
  hammingDistance,
  inspectImage,
  slicePngVertically,
} from 'pngtool';
export type { DecodedPng, ImageDiffResult, ImageMetadata, ImageTile } from 'pngtool';
