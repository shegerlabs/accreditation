import sharp from 'sharp'
import { detectFaces, type Face, type RawImage } from './face-detection.server'
import {
	findPhotoProblem,
	PHOTO_HEIGHT,
	PHOTO_PROBLEM_MESSAGES,
	PHOTO_WIDTH,
} from './passport-photo'

export const PHOTO_MESSAGES = {
	unreadable:
		'This photo could not be read. Please choose a different JPG or PNG file.',
	noFace:
		"We couldn't find a clear face in this photo. Face the camera in good light, with nothing covering your face, and try again.",
	manyFaces:
		'This photo has more than one person in it. Please use a photo of just yourself.',
	cutOff:
		'Your head is cut off at the edge of this photo. Please use a photo that shows your whole head and the top of your shoulders.',
	tooSmall:
		'Your face is too small in this photo. Move closer to the camera or use a higher-quality photo.',
}

// Large enough for the 413x531 output without wasting memory on 48MP photos.
const WORKING_SIZE = 2000

// A face the model is less sure of than this is usually covered, turned away
// or badly lit. Covering a face from below the eyes drops it to about 0.6.
const MIN_FACE_SCORE = 0.75

// Another face counts as a second person if it is at least this big relative
// to the main one. Smaller ones are people far in the background.
const SECOND_FACE_SIZE = 0.5

// Where the face sits in the crop. The detector's box runs from the forehead
// to the chin, so 0.55 of the height leaves room for hair and shoulders.
const FACE_BOX_SHARE = 0.55
const EYE_LINE = 0.42

// Below this many source pixels across, the crop gets blown up and blurry.
const MIN_CROP_WIDTH = 250

// Soft problems: the photo is accepted, but the registrant is told it may be
// rejected. Thresholds come from sharp, blurred, darkened and brightened
// versions of real portraits (tests/fixtures/photos).
export const PHOTO_WARNINGS = {
	blurry:
		'This photo looks blurry. Hold the camera still, make sure it is focused, and use good light.',
	dark: 'Your face looks too dark. Face a window or a light and try again.',
	bright:
		'Your face looks washed out by too much light. Move away from direct light or turn off the flash.',
}

export type PhotoWarning = keyof typeof PHOTO_WARNINGS

// Sharpness of the printed face: variance of the Laplacian after contrast is
// stretched. Sharp portraits score above 200, a slight blur drops below 40.
const MIN_SHARPNESS = 60
// Brightness of the brightest tenth of the face, 0-255. A well lit face is
// around 190-205; underexposed by about two thirds it falls to 70. Kept low
// so dark skin in ordinary light isn't flagged.
const MIN_FACE_HIGHLIGHT = 70
// Share of the face that is pure white. Normal photos have none.
const MAX_BLOWN_OUT = 0.3

export type NormalizedPhoto =
	| { ok: true; jpeg: Buffer; warnings: PhotoWarning[] }
	| { ok: false; message: string }

type Crop = { left: number; top: number; width: number; height: number }

/**
 * Turns an uploaded photo into the stored 35x45mm JPEG.
 *
 * - Follows the EXIF orientation, so phone photos are not sideways.
 * - Puts transparent areas on white. Encoding transparency straight to JPEG
 *   turns it black, which is what happened to cut-out PNGs before.
 * - Finds the face and crops 413x531 around it.
 * - Drops all metadata, including the GPS position phones record.
 *
 * Refuses photos with no clear face, more than one person, a head cut off at
 * the edge or a face too small to use, and results that are black, blank or
 * green.
 */
export async function normalizePassportPhoto(
	input: Buffer,
): Promise<NormalizedPhoto> {
	let image: RawImage
	try {
		const { data, info } = await sharp(input, { failOn: 'error' })
			.rotate()
			.flatten({ background: '#ffffff' })
			.toColourspace('srgb')
			.resize(WORKING_SIZE, WORKING_SIZE, {
				fit: 'inside',
				withoutEnlargement: true,
			})
			.removeAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true })
		image = { data, width: info.width, height: info.height, channels: 3 }
	} catch {
		return { ok: false, message: PHOTO_MESSAGES.unreadable }
	}

	// Checked before face detection so a black or green photo gets the message
	// that says what actually went wrong.
	const problem = findPhotoProblem(
		image.data,
		image.width,
		image.height,
		image.channels,
	)
	if (problem) return { ok: false, message: PHOTO_PROBLEM_MESSAGES[problem] }

	const found = await findCrop(image)
	if (typeof found === 'string') return { ok: false, message: found }
	const { crop, face } = found

	const jpeg = await sharp(image.data, { raw: image })
		.extract(crop)
		.resize(PHOTO_WIDTH, PHOTO_HEIGHT, { fit: 'fill' })
		.jpeg({ quality: 90 })
		.toBuffer()

	const warnings = face ? await findWarnings(jpeg, faceInCrop(face, crop)) : []
	return { ok: true, jpeg, warnings }
}

type Box = { left: number; top: number; width: number; height: number }

/** The face's box in the 413x531 output, inset to skip hair and background. */
function faceInCrop(face: Face, crop: Crop): Box {
	const scale = PHOTO_WIDTH / crop.width
	const inset = 0.15
	const left = (face.x + face.width * inset - crop.left) * scale
	const top = (face.y + face.height * inset - crop.top) * scale
	const width = face.width * (1 - 2 * inset) * scale
	const height = face.height * (1 - 2 * inset) * scale
	const x0 = clamp(Math.round(left), 0, PHOTO_WIDTH - 1)
	const y0 = clamp(Math.round(top), 0, PHOTO_HEIGHT - 1)
	return {
		left: x0,
		top: y0,
		width: clamp(Math.round(width), 1, PHOTO_WIDTH - x0),
		height: clamp(Math.round(height), 1, PHOTO_HEIGHT - y0),
	}
}

/**
 * Measured on the face as it will be printed, so a small face blown up to
 * 413x531 counts as blurry too.
 */
async function findWarnings(jpeg: Buffer, face: Box): Promise<PhotoWarning[]> {
	const grey = await sharp(jpeg).extract(face).greyscale().raw().toBuffer()
	const sorted = Uint8Array.from(grey).sort()
	const highlight = sorted[Math.floor(sorted.length * 0.9)]!
	const blownOut = sorted.length - sorted.findIndex(v => v >= 250)

	const warnings: PhotoWarning[] = []
	if (highlight < MIN_FACE_HIGHLIGHT) warnings.push('dark')
	if (
		sorted[sorted.length - 1]! >= 250 &&
		blownOut / sorted.length > MAX_BLOWN_OUT
	) {
		warnings.push('bright')
	}

	const stretched = await sharp(jpeg)
		.extract(face)
		.greyscale()
		.normalise()
		.raw()
		.toBuffer()
	if (laplacianVariance(stretched, face.width, face.height) < MIN_SHARPNESS) {
		warnings.push('blurry')
	}
	return warnings
}

function laplacianVariance(grey: Buffer, width: number, height: number) {
	let sum = 0
	let sumSq = 0
	let n = 0
	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			const i = y * width + x
			const value =
				grey[i - 1]! +
				grey[i + 1]! +
				grey[i - width]! +
				grey[i + width]! -
				4 * grey[i]!
			sum += value
			sumSq += value * value
			n++
		}
	}
	return n === 0 ? 0 : sumSq / n - (sum / n) ** 2
}

/** The crop around the face, or the message explaining why there isn't one. */
async function findCrop(
	image: RawImage,
): Promise<{ crop: Crop; face?: Face } | string> {
	let faces: Face[]
	try {
		faces = await detectFaces(image)
	} catch (error) {
		// Registration must keep working if the model can't load on a host.
		// The photo still goes to validators, who check it by eye.
		console.error('Face detection failed, using a centre crop', error)
		return { crop: centreCrop(image) }
	}

	const face = faces[0]
	if (!face || face.score < MIN_FACE_SCORE) return PHOTO_MESSAGES.noFace

	const others = faces
		.slice(1)
		.filter(
			other =>
				other.score >= MIN_FACE_SCORE &&
				other.width >= face.width * SECOND_FACE_SIZE,
		)
	if (others.length > 0) return PHOTO_MESSAGES.manyFaces

	// Room for hair above the box, ears at the sides and the chin below.
	const head = {
		left: face.x - face.width * 0.1,
		top: face.y - face.height * 0.2,
		right: face.x + face.width * 1.1,
		bottom: face.y + face.height * 1.05,
	}
	if (
		head.left < 0 ||
		head.top < 0 ||
		head.right > image.width ||
		head.bottom > image.height
	) {
		return PHOTO_MESSAGES.cutOff
	}

	const crop = faceCrop(image, face)
	return crop ? { crop, face } : PHOTO_MESSAGES.tooSmall
}

function faceCrop(image: RawImage, face: Face): Crop | null {
	const aspect = PHOTO_WIDTH / PHOTO_HEIGHT
	let height = face.height / FACE_BOX_SHARE
	let width = height * aspect

	// A face close to the camera wants a crop bigger than the photo, so the
	// head ends up a little larger in the frame.
	const fit = Math.min(1, image.width / width, image.height / height)
	width *= fit
	height *= fit
	if (width < MIN_CROP_WIDTH) return null

	const eyeX = (face.rightEye.x + face.leftEye.x) / 2
	const eyeY = (face.rightEye.y + face.leftEye.y) / 2
	return toPixels(image, {
		left: eyeX - width / 2,
		top: eyeY - height * EYE_LINE,
		width,
		height,
	})
}

function centreCrop(image: RawImage): Crop {
	const aspect = PHOTO_WIDTH / PHOTO_HEIGHT
	const width = Math.min(image.width, image.height * aspect)
	const height = width / aspect
	return toPixels(image, {
		left: (image.width - width) / 2,
		top: (image.height - height) / 2,
		width,
		height,
	})
}

/** Rounds a crop to whole pixels and slides it inside the image. */
function toPixels(image: RawImage, crop: Crop): Crop {
	const width = Math.min(image.width, Math.round(crop.width))
	const height = Math.min(image.height, Math.round(crop.height))
	return {
		left: clamp(Math.round(crop.left), 0, image.width - width),
		top: clamp(Math.round(crop.top), 0, image.height - height),
		width,
		height,
	}
}

function clamp(value: number, min: number, max: number) {
	return Math.min(max, Math.max(min, value))
}
