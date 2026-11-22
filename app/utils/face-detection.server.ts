import path from 'node:path'
import * as ort from 'onnxruntime-node'
import sharp from 'sharp'

// YuNet (OpenCV Zoo, MIT licence). See models/face_detection_yunet_2023mar.LICENSE.
const MODEL_PATH = path.join(
	process.cwd(),
	'models',
	'face_detection_yunet_2023mar.onnx',
)
const INPUT_SIZE = 640
const STRIDES = [8, 16, 32] as const
const MIN_SCORE = 0.5
const NMS_IOU = 0.3

type Point = { x: number; y: number }

export type Face = {
	x: number
	y: number
	width: number
	height: number
	score: number
	rightEye: Point
	leftEye: Point
	nose: Point
	mouthRight: Point
	mouthLeft: Point
}

export type RawImage = {
	data: Buffer
	width: number
	height: number
	channels: 3
}

let session: Promise<ort.InferenceSession> | undefined

function getSession() {
	session ??= ort.InferenceSession.create(MODEL_PATH).catch(error => {
		session = undefined
		throw error
	})
	return session
}

/**
 * Finds faces in an RGB image, most confident first, in the image's own
 * pixel coordinates. The image is scaled to fit 640x640 for the model.
 */
export async function detectFaces(image: RawImage): Promise<Face[]> {
	const scale = INPUT_SIZE / Math.max(image.width, image.height)
	const scaledWidth = Math.max(1, Math.round(image.width * scale))
	const scaledHeight = Math.max(1, Math.round(image.height * scale))

	const pixels = await sharp(image.data, { raw: image })
		.resize(scaledWidth, scaledHeight, { fit: 'fill' })
		.extend({
			right: INPUT_SIZE - scaledWidth,
			bottom: INPUT_SIZE - scaledHeight,
			background: '#000000',
		})
		.raw()
		.toBuffer()

	// The model takes BGR planes of 0-255 floats.
	const plane = INPUT_SIZE * INPUT_SIZE
	const input = new Float32Array(3 * plane)
	for (let i = 0; i < plane; i++) {
		input[i] = pixels[i * 3 + 2]!
		input[plane + i] = pixels[i * 3 + 1]!
		input[2 * plane + i] = pixels[i * 3]!
	}

	const model = await getSession()
	const outputs = await model.run({
		input: new ort.Tensor('float32', input, [1, 3, INPUT_SIZE, INPUT_SIZE]),
	})

	const faces: Face[] = []
	for (const stride of STRIDES) {
		const cls = outputs[`cls_${stride}`]!.data as Float32Array
		const obj = outputs[`obj_${stride}`]!.data as Float32Array
		const bbox = outputs[`bbox_${stride}`]!.data as Float32Array
		const kps = outputs[`kps_${stride}`]!.data as Float32Array
		const cols = INPUT_SIZE / stride

		for (let i = 0; i < cls.length; i++) {
			const score = Math.sqrt(clamp01(cls[i]!) * clamp01(obj[i]!))
			if (score < MIN_SCORE) continue

			const col = i % cols
			const row = Math.floor(i / cols)
			const cx = (col + bbox[i * 4]!) * stride
			const cy = (row + bbox[i * 4 + 1]!) * stride
			const w = Math.exp(bbox[i * 4 + 2]!) * stride
			const h = Math.exp(bbox[i * 4 + 3]!) * stride
			const point = (n: number): Point => ({
				x: ((kps[i * 10 + n * 2]! + col) * stride) / scale,
				y: ((kps[i * 10 + n * 2 + 1]! + row) * stride) / scale,
			})

			faces.push({
				x: (cx - w / 2) / scale,
				y: (cy - h / 2) / scale,
				width: w / scale,
				height: h / scale,
				score,
				rightEye: point(0),
				leftEye: point(1),
				nose: point(2),
				mouthRight: point(3),
				mouthLeft: point(4),
			})
		}
	}

	return nonMaximumSuppression(faces)
}

function clamp01(value: number) {
	return Math.min(1, Math.max(0, value))
}

function nonMaximumSuppression(faces: Face[]) {
	const kept: Face[] = []
	for (const face of faces.sort((a, b) => b.score - a.score)) {
		if (kept.every(other => overlap(face, other) <= NMS_IOU)) kept.push(face)
	}
	return kept
}

function overlap(a: Face, b: Face) {
	const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
	const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
	if (width <= 0 || height <= 0) return 0
	const intersection = width * height
	return intersection / (a.width * a.height + b.width * b.height - intersection)
}
