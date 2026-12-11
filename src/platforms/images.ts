import { getCloudflareContext } from '@opennextjs/cloudflare';
import exifr from 'exifr';

// Minimal structural types for the Images binding (the generated
// CloudflareEnv types are not committed).
type ImagesTransformOptions = {
  width?: number;
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop';
  rotate?: 0 | 90 | 180 | 270 | 360;
  blur?: number;
  saturation?: number;
};

type ImagesHandle = {
  transform: (options: ImagesTransformOptions) => ImagesHandle;
  output: (options: {
    format: string
    quality?: number
  }) => Promise<{ response: () => Response }>
};

type ImagesBinding = {
  input: (input: ArrayBuffer | Uint8Array) => ImagesHandle;
  info: (input: ArrayBuffer | Uint8Array) => Promise<{
    width: number
    height: number
    format: string
    fileSize: number
  }>;
};

// Images binding rejects inputs over 20MB
const MAX_IMAGES_INPUT_BYTES = 20 * 1024 * 1024;

export const isTooLargeForImagesBinding = (
  bytes: ArrayBuffer | Uint8Array,
) => bytes.byteLength > MAX_IMAGES_INPUT_BYTES;

const getImagesBinding = (): ImagesBinding => (
  getCloudflareContext().env as unknown as { IMAGES: ImagesBinding }
).IMAGES;

// Mirrors sharp's rotate(): only orientations 1, 3, 6, 8 are supported
const ORIENTATION_ROTATION: Record<number, 0 | 90 | 180 | 270 | 360> = {
  3: 180,
  6: 90,
  8: 270,
};

const getAutoRotation = async (
  bytes: ArrayBuffer | Uint8Array,
): Promise<0 | 90 | 180 | 270 | 360> => {
  try {
    const parsed = await exifr.parse(bytes, { pick: ['Orientation'] }) as
      { Orientation?: number } | undefined;
    return ORIENTATION_ROTATION[parsed?.Orientation ?? 1] ?? 0;
  } catch {
    return 0;
  }
};

type ConvertImageOptions = {
  quality?: number
  width?: number
  fit?: ImagesTransformOptions['fit']
  blur?: number
  saturation?: number
  autoRotate?: boolean
};

export const convertImage = async (
  input: ArrayBuffer | Uint8Array,
  options: ConvertImageOptions & { format: 'image/jpeg' | 'image/png' },
): Promise<Buffer> => {
  if (isTooLargeForImagesBinding(input)) {
    throw new Error('Image exceeds Images binding 20MB input limit');
  }
  const transformOptions: ImagesTransformOptions = {
    rotate: options.autoRotate === false ? 0 : await getAutoRotation(input),
  };
  if (options.width !== undefined) { transformOptions.width = options.width; }
  if (options.fit !== undefined) { transformOptions.fit = options.fit; }
  if (options.blur !== undefined) { transformOptions.blur = options.blur; }
  if (options.saturation !== undefined) {
    transformOptions.saturation = options.saturation;
  }
  const result = await getImagesBinding()
    .input(input)
    .transform(transformOptions)
    .output({ format: options.format, quality: options.quality });
  const response = result.response();
  if (!response.ok) {
    throw new Error(`Images binding failed: ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
};

export const convertImageToJpeg = (
  input: ArrayBuffer | Uint8Array,
  options: ConvertImageOptions = {},
) => convertImage(input, { ...options, format: 'image/jpeg' });

export const convertImageToPng = (
  input: ArrayBuffer | Uint8Array,
  options: ConvertImageOptions = {},
) => convertImage(input, { ...options, format: 'image/png' });

export const getImageInfo = async (
  input: ArrayBuffer | Uint8Array,
) => getImagesBinding().info(input);
