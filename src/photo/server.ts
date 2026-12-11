import {
  deleteFilesWithPrefix,
  getFileNamePartsFromStorageUrl,
} from '@/platforms/storage';
import { convertFormDataToPhotoDbInsert } from '@/photo/form';
import {
  FujifilmSimulation,
  getFujifilmSimulationFromMakerNote,
} from '@/platforms/fujifilm/simulation';
import { ExifData, ExifParserFactory } from 'ts-exif-parser';
import { PhotoFormData } from './form';
import {
  convertImageToJpeg,
  isTooLargeForImagesBinding,
} from '@/platforms/images';
import piexif from 'piexifjs';
import {
  AUTO_GENERATE_LOCATIONS,
  GEO_PRIVACY_ENABLED,
  HAS_LOCATION_SERVICES,
  PRESERVE_ORIGINAL_UPLOADS,
} from '@/app/config';
import { isExifForFujifilm } from '@/platforms/fujifilm/server';
import {
  FujifilmRecipe,
  getFujifilmRecipeFromMakerNote,
} from '@/platforms/fujifilm/recipe';
import {
  getNikonPictureControlFromMakerNote,
  NikonPictureControl,
} from '@/platforms/nikon/simulation';
import { isExifForNikon } from '@/platforms/nikon/server';
import {
  deletePhoto,
  getCustomRecipeTitleForData,
  renameRecipeForMatchingPhotos,
} from '@/photo/query';
import { MAX_PHOTO_UPLOAD_SIZE_IN_BYTES, PhotoDbInsert } from '.';
import { convertExifToFormData } from './form/server';
import { getColorFieldsForPhotoForm } from './color/server';
import exifr from 'exifr';
import { getCompatibleExifValue } from '@/utility/exif';
import { fetchUrlWithByteLimit } from '@/utility/fetch';
import { fetchPhotoImageForManipulation } from './storage';
import { getPlaceFromCoordinates } from '@/platforms/google-places';
import {
  isOmSystemCamera,
  OmRecipe,
} from '@/platforms/om-system/recipe';
import {
  getOmFocalLengthIn35MmFormat,
  getOmRecipeFromMakerNote,
} from '@/platforms/om-system/server';

import { createOmRecipeData, getOmRecipe, isOmRecipeData, parseRecipeData }
  from '@/recipe/serialization';
import { isRecipeHashKey } from '@/recipe/key';
import {
  createRecipeHashKey,
  createRecipeIdentityKey,
} from '@/recipe/server';

const IMAGE_WIDTH_BLUR = 200;
const IMAGE_WIDTH_DEFAULT = 200;
const IMAGE_QUALITY_DEFAULT = 80;

// Buffers an image, refusing to exceed `maxBytes`, so that oversized
// photos fail fast instead of exhausting serverless memory
export const fetchImageUrlSafely = (url: string) =>
  fetchUrlWithByteLimit(url, MAX_PHOTO_UPLOAD_SIZE_IN_BYTES);

export const extractImageDataFromBlobPath = async (
  blobPath: string, {
    includeInitialPhotoFields,
    generateBlurData,
    generateResizedImage,
    updateColorFields = true,
    lookupLocation,
    refreshOmRecipe = false,
  }: {
    includeInitialPhotoFields?: boolean
    generateBlurData?: boolean
    generateResizedImage?: boolean
    updateColorFields?: boolean
    lookupLocation?: boolean
    // Refresh known OM photos even if the source lost its camera tags.
    refreshOmRecipe?: boolean
  } = {},
): Promise<{
  blobId?: string
  formDataFromExif?: Partial<PhotoFormData>
  imageResizedBase64?: string
  shouldStripGpsData?: boolean
  fileBytes?: ArrayBuffer
  error?: string
}> => {
  const url = decodeURIComponent(blobPath);

  const {
    fileExtension: extension,
    fileId: blobId,
  } = getFileNamePartsFromStorageUrl(url);

  let dataExif: ExifData | undefined;
  let dataExifr: any | undefined;
  let film: FujifilmSimulation | NikonPictureControl | undefined;
  let recipe: FujifilmRecipe | undefined;
  let omRecipe: OmRecipe | undefined;
  let didCheckOmRecipe = false;
  let blurData: string | undefined;
  let imageResizedBase64: string | undefined;
  let shouldStripGpsData = false;
  let error: string | undefined;

  const fileBytes = blobPath
    ? await fetchImageUrlSafely(url)
      .catch(e => {
        error = `Error fetching image from ${url}: "${e.message}"`;
        return undefined;
      })
    : undefined;

  try {
    if (fileBytes) {
      // Pass global explicitly: the factory otherwise evals to find it,
      // which Workers disallows.
      const parser = ExifParserFactory.create(
        Buffer.from(fileBytes),
        globalThis,
      );

      // Data for form
      parser.enableBinaryFields(false);
      dataExif = parser.parse();
      dataExifr = await exifr.parse(fileBytes, { xmp: true });

      // Capture film simulation for Fujifilm or Picture Control for Nikon
      const isOmCamera = isOmSystemCamera(dataExif.tags?.Make);
      if (isExifForFujifilm(dataExif) || isExifForNikon(dataExif) ||
        isOmCamera) {
        // Parse exif data again with binary fields
        // in order to access MakerNote tag
        parser.enableBinaryFields(true);
        const exifDataBinary = parser.parse();
        const makerNote = exifDataBinary.tags?.MakerNote;
        if (Buffer.isBuffer(makerNote)) {
          if (isExifForFujifilm(dataExif)) {
            film = getFujifilmSimulationFromMakerNote(makerNote);
            recipe = getFujifilmRecipeFromMakerNote(makerNote);
          } else if (isExifForNikon(dataExif)) {
            film = getNikonPictureControlFromMakerNote(makerNote);
          } else if (isOmCamera) {
            omRecipe = getOmRecipeFromMakerNote(makerNote);
            const equivalent = Number(getCompatibleExifValue(
              'FocalLengthIn35mmFormat', dataExif, dataExifr,
            ));
            if ((!Number.isFinite(equivalent) || equivalent <= 0) &&
              dataExif.tags) {
              const focalLength = Number(
                getCompatibleExifValue('FocalLength', dataExif, dataExifr),
              );
              const digitalZoomRatio = Number(getCompatibleExifValue(
                'DigitalZoomRatio', dataExif, dataExifr,
              ));
              dataExif.tags.FocalLengthIn35mmFormat =
                getOmFocalLengthIn35MmFormat(
                  makerNote, focalLength, digitalZoomRatio,
                )?.toString();
            }
          }
        }
      }
      didCheckOmRecipe = isOmCamera || (refreshOmRecipe && !recipe);

      if (generateBlurData) {
        blurData = await blurImage(fileBytes);
      }

      if (generateResizedImage) {
        imageResizedBase64 = await resizeImage(fileBytes);
      }

      shouldStripGpsData = GEO_PRIVACY_ENABLED && (
        Boolean(getCompatibleExifValue('GPSLatitude', dataExif, dataExifr)) ||
        Boolean(getCompatibleExifValue('GPSLongitude', dataExif, dataExifr))
      );
    }
  } catch (e) {
    error = `Error extracting image data from ${url}: "${e}"`;
  }

  if (error) { console.log(error); }

  const colorFields = updateColorFields
    ? await getColorFieldsForPhotoForm(url, undefined, undefined, fileBytes)
    : undefined;

  const formDataFromExif: Partial<PhotoFormData> | undefined = dataExif
    ? {
      ...includeInitialPhotoFields && {
        hidden: 'false',
        favorite: 'false',
        extension,
        url,
      },
      ...generateBlurData && { blurData },
      ...convertExifToFormData(dataExif, dataExifr, film, recipe),
      ...didCheckOmRecipe && {
        recipeData: JSON.stringify(createOmRecipeData(omRecipe)),
      },
      ...colorFields,
    }
    : undefined;

  if (formDataFromExif && (recipe || didCheckOmRecipe)) {
    const recipeTitle = await getAutoRecipeTitle(
      formDataFromExif.recipeData,
      formDataFromExif.film,
    );
    // OM titles always reflect the source, Fujifilm titles only matches
    if (recipeTitle || didCheckOmRecipe) {
      formDataFromExif.recipeTitle = recipeTitle ?? '';
    }
  }

  return {
    blobId,
    ...formDataFromExif && {
      formDataFromExif: {
        ...formDataFromExif,
        ...await getLocationFormFieldsFromExif(
          formDataFromExif,
          lookupLocation,
        ),
      },
    },
    imageResizedBase64,
    shouldStripGpsData,
    fileBytes,
    error,
  };
};

const getLocationFormFieldsFromExif = async (
  formData: Partial<PhotoFormData>,
  lookupLocation?: boolean,
): Promise<Partial<PhotoFormData> | undefined> => {
  if (
    !lookupLocation ||
    !AUTO_GENERATE_LOCATIONS ||
    GEO_PRIVACY_ENABLED ||
    !HAS_LOCATION_SERVICES ||
    !formData.latitude ||
    !formData.longitude
  ) {
    return;
  }

  const latitude = parseFloat(formData.latitude);
  const longitude = parseFloat(formData.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return;
  }

  try {
    const place = await getPlaceFromCoordinates(latitude, longitude);
    if (!place) { return; }
    return {
      location: JSON.stringify(place),
      locationDisplayName: place.nameFormatted ?? place.name,
    };
  } catch (e) {
    console.log('Error looking up place from coordinates', e);
  }
};

// Binding output strips metadata (including GPS), so orientation is
// applied to pixels via autoRotate. Returns undefined for inputs the
// Images binding rejects (e.g. over 20MB) so callers can degrade.
const generateBase64 = async (
  image: ArrayBuffer,
  options?: { width?: number; blur?: boolean },
): Promise<string | undefined> =>
  convertImageToJpeg(image, {
    width: options?.width,
    blur: options?.blur ? 4 : undefined,
    saturation: options?.blur ? 1.15 : undefined,
    quality: IMAGE_QUALITY_DEFAULT,
  })
    .then(data => `data:image/jpeg;base64,${data.toString('base64')}`)
    .catch(() => undefined);

const resizeImage = async (
  image: ArrayBuffer,
  width = IMAGE_WIDTH_DEFAULT,
) =>
  generateBase64(image, { width });

const blurImage = async (image: ArrayBuffer) =>
  generateBase64(image, { width: IMAGE_WIDTH_BLUR, blur: true });

export const getImageBase64FromUrl = async (url: string) =>
  fetch(decodeURIComponent(url))
    .then(res => res.arrayBuffer())
    .then(async buffer => await generateBase64(buffer) ?? '')
    .catch(e => {
      console.log(`Error getting image base64 from URL (${url})`, e);
      return '';
    });

export const resizeImageForPhotoUrl = async (
  url: string,
  width?: number,
) => 
  fetchPhotoImageForManipulation(url)
    .then(async buffer => await resizeImage(buffer, width) ?? '')
    .catch(e => {
      console.log(`Error resizing image from URL (${url})`, e);
      return '';
    });

export const blurImageForPhotoUrl = async (url: string) => 
  fetchPhotoImageForManipulation(url)
    .then(async buffer => await blurImage(buffer) ?? '')
    .catch(e => {
      console.log(`Error blurring image from URL (${url})`, e);
      return '';
    });

export const resizeImageToBytes = async (
  image: ArrayBuffer,
  width: number,
  quality = IMAGE_QUALITY_DEFAULT,
  withoutEnlargement?: boolean,
) => {
  // Images binding rejects inputs over 20MB; derivatives for very large
  // originals fall back to the original bytes (serving still optimizes
  // via next/image).
  if (isTooLargeForImagesBinding(image)) {
    return Buffer.from(image);
  }
  return convertImageToJpeg(image, {
    width,
    quality,
    fit: withoutEnlargement ? 'scale-down' : 'contain',
  });
};

// Losslessly strips the GPS IFD, preserving all other EXIF. Non-JPEG or
// unreadable EXIF falls back to a re-encode, which drops all metadata.
export const removeGpsData = async (image: ArrayBuffer) => {
  try {
    const jpeg = Buffer.from(image).toString('binary');
    const exifObj = piexif.load(jpeg);
    if (Object.keys(exifObj['GPS'] ?? {}).length === 0) {
      return Buffer.from(image);
    }
    exifObj['GPS'] = {};
    return Buffer.from(
      piexif.insert(piexif.dump(exifObj), jpeg),
      'binary',
    );
  } catch {
    return convertImageToJpeg(image, {
      quality: PRESERVE_ORIGINAL_UPLOADS ? 95 : 80,
    });
  }
};

// Prefer a custom title already given to matching recipe data
export const getAutoRecipeTitle = async (
  recipeData?: string,
  film?: string,
) =>
  recipeData
    ? await getCustomRecipeTitleForData(recipeData, film) ??
      createRecipeHashKey(recipeData)
    : undefined;

type RecipeFields = { recipeData?: string | object, film?: string };

// Custom titles survive re-extraction while their recipe is unchanged
export const shouldPreserveRecipeTitle = (
  title: string | undefined,
  previous: RecipeFields,
  next: RecipeFields,
) => {
  if (!title || isRecipeHashKey(title)) { return false; }
  const previousKey =
    createRecipeIdentityKey(previous.recipeData, previous.film);
  return previousKey !== undefined &&
    previousKey === createRecipeIdentityKey(next.recipeData, next.film);
};

export const convertFormDataToPhotoDbInsertAndLookupRecipeTitle =
  async (...args: Parameters<typeof convertFormDataToPhotoDbInsert>):
    Promise<ReturnType<typeof convertFormDataToPhotoDbInsert>> => {
    const photo = convertFormDataToPhotoDbInsert(...args);

    const data = parseRecipeData(photo.recipeData);
    if (isOmRecipeData(data)) {
      const recipe = isOmSystemCamera(photo.make)
        ? getOmRecipe(data) : undefined;
      photo.recipeData = JSON.stringify(createOmRecipeData(recipe));
    }

    if (!photo.recipeTitle) {
      photo.recipeTitle =
        await getAutoRecipeTitle(photo.recipeData, photo.film);
    } else if (isRecipeHashKey(photo.recipeTitle)) {
      // Derive hash titles from data rather than trusting a submitted title
      photo.recipeTitle = createRecipeHashKey(photo.recipeData);
    }

    return photo;
  };

export const propagateRecipeTitleIfNecessary = async (
  formData: FormData,
  photo: PhotoDbInsert,
  previousTitle?: string,
) => {
  if (
    // Only propagate recipe title if set by user before lookup
    formData.get('recipeTitle') &&
    photo.recipeTitle &&
    photo.recipeTitle !== previousTitle
  ) {
    await renameRecipeForMatchingPhotos({
      photoId: photo.id,
      previousTitle,
      title: photo.recipeTitle,
      recipeData: photo.recipeData,
      film: photo.film,
    });
  }
};

export const deletePhotoAndFiles = async (
  photoId: string,
  photoUrl: string,
) =>
  deletePhoto(photoId)
    .then(() => {
      const { fileNameBase } = getFileNamePartsFromStorageUrl(photoUrl);
      return deleteFilesWithPrefix(fileNameBase);
    });
