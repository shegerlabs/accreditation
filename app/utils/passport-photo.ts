// 35x45mm at 300 DPI
export const PHOTO_WIDTH = 413
export const PHOTO_HEIGHT = 531

// Photos are uploaded as the original file and cropped on the server, so
// they get more room than other documents. Phone photos are often 3-6 MB.
export const PHOTO_MAX_UPLOAD_MB = 10

export const PHOTO_CHECK_PATH = '/resources/photo-check'

type PhotoCheckPassed = {
	ok: true
	/** The 413x531 crop that will be stored, as a data URL. */
	preview: string
	warnings: string[]
}

/** What the photo check endpoint returns when a photo is chosen. */
export type PhotoCheckResult = PhotoCheckPassed | { ok: false; message: string }

export type PhotoProblem = 'green' | 'blank'

export const PHOTO_PROBLEM_MESSAGES: Record<PhotoProblem, string> = {
	green:
		'This photo came out with a green tint, which can happen on some phones and browsers. Please take the photo again or choose a different file.',
	blank:
		'This photo came out black or blank. Please take the photo again or choose a different file.',
}

/**
 * True when the middle of the image, where the face sits, is mostly saturated
 * green. Some GPU drivers drop the colour channels of a YUV frame while
 * decoding or drawing it, which keeps the brightness but turns the picture
 * green. A face is never green, so a real photo against a green wall passes.
 *
 * `channels` is 4 for canvas RGBA data and 3 for sharp's raw RGB output.
 */
export function hasGreenCast(
	data: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number,
	channels = 4,
): boolean {
	const x0 = Math.floor(width * 0.25)
	const x1 = Math.ceil(width * 0.75)
	const y0 = Math.floor(height * 0.2)
	const y1 = Math.ceil(height * 0.8)

	let sampled = 0
	let green = 0
	for (let y = y0; y < y1; y += 2) {
		for (let x = x0; x < x1; x += 2) {
			const i = (y * width + x) * channels
			const r = data[i]!
			const g = data[i + 1]!
			const b = data[i + 2]!
			sampled++
			if (g - Math.max(r, b) > 50) green++
		}
	}
	return sampled > 0 && green / sampled > 0.6
}

/**
 * True when the image is close to solid black, or one flat colour with
 * nothing in it. A camera frame grabbed before the sensor delivers anything,
 * or an image the browser failed to draw, comes out like this.
 */
export function isBlank(
	data: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number,
	channels = 4,
): boolean {
	let n = 0
	let sum = 0
	let sumSq = 0
	for (let y = 0; y < height; y += 2) {
		for (let x = 0; x < width; x += 2) {
			const i = (y * width + x) * channels
			const luma =
				0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!
			n++
			sum += luma
			sumSq += luma * luma
		}
	}
	if (n === 0) return true
	const mean = sum / n
	const stdev = Math.sqrt(Math.max(0, sumSq / n - mean * mean))
	return mean < 20 || stdev < 4
}

export function findPhotoProblem(
	data: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number,
	channels = 4,
): PhotoProblem | null {
	if (isBlank(data, width, height, channels)) return 'blank'
	if (hasGreenCast(data, width, height, channels)) return 'green'
	return null
}

export function isPhotoProblemMessage(message: string) {
	return Object.values(PHOTO_PROBLEM_MESSAGES).includes(message)
}

/**
 * Grabs the current camera frame as a full-size JPEG. Cropping happens on the
 * server; the frame is only checked here so the user can retake straight away.
 *
 * `willReadFrequently` keeps the canvas on the CPU, away from the GPU paths
 * that produce green images.
 */
export async function captureVideoFrame(
	video: HTMLVideoElement,
	fileName: string,
): Promise<File> {
	const width = video.videoWidth
	const height = video.videoHeight
	const canvas = document.createElement('canvas')
	canvas.width = width
	canvas.height = height
	const ctx = canvas.getContext('2d', { willReadFrequently: true })
	if (!ctx) throw new Error('Could not get canvas context')
	ctx.drawImage(video, 0, 0, width, height)

	const { data } = ctx.getImageData(0, 0, width, height)
	const problem = findPhotoProblem(data, width, height)
	if (problem) throw new Error(PHOTO_PROBLEM_MESSAGES[problem])

	const blob = await new Promise<Blob | null>(resolve =>
		canvas.toBlob(resolve, 'image/jpeg', 0.92),
	)
	if (!blob) throw new Error('Failed to create blob from canvas')

	return new File([blob], fileName, {
		type: 'image/jpeg',
		lastModified: Date.now(),
	})
}
