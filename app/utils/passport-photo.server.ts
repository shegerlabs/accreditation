import sharp from 'sharp'
import {
	findPhotoProblem,
	PHOTO_HEIGHT,
	PHOTO_PROBLEM_MESSAGES,
	PHOTO_WIDTH,
} from './passport-photo'

const UNREADABLE_MESSAGE =
	'This photo could not be read. Please choose a different JPG or PNG file.'

export type NormalizedPhoto =
	| { ok: true; jpeg: Buffer }
	| { ok: false; message: string }

/**
 * Turns an uploaded photo into the stored 35x45mm JPEG.
 *
 * - Follows the EXIF orientation, so phone photos are not sideways.
 * - Puts transparent areas on white. Encoding transparency straight to JPEG
 *   turns it black, which is what happened to cut-out PNGs before.
 * - Converts to sRGB and centre-crops to 413x531.
 * - Drops all metadata, including the GPS position phones record.
 *
 * Then refuses the result if it is black, blank, or green.
 */
export async function normalizePassportPhoto(
	input: Buffer,
): Promise<NormalizedPhoto> {
	let jpeg: Buffer
	try {
		jpeg = await sharp(input, { failOn: 'error' })
			.rotate()
			.flatten({ background: '#ffffff' })
			.resize(PHOTO_WIDTH, PHOTO_HEIGHT, { fit: 'cover', position: 'centre' })
			.toColourspace('srgb')
			.jpeg({ quality: 90 })
			.toBuffer()
	} catch {
		return { ok: false, message: UNREADABLE_MESSAGE }
	}

	const { data, info } = await sharp(jpeg)
		.raw()
		.toBuffer({ resolveWithObject: true })
	const problem = findPhotoProblem(data, info.width, info.height, info.channels)
	if (problem) return { ok: false, message: PHOTO_PROBLEM_MESSAGES[problem] }

	return { ok: true, jpeg }
}
