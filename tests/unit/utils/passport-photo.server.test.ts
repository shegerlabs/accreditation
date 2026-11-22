// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { detectFaces } from '~/utils/face-detection.server'
import { PHOTO_PROBLEM_MESSAGES } from '~/utils/passport-photo'
import {
	normalizePassportPhoto,
	PHOTO_MESSAGES,
	type PhotoWarning,
} from '~/utils/passport-photo.server'

const fixture = (name: string) =>
	readFileSync(path.join(process.cwd(), 'tests/fixtures/photos', name))

const portraits = ['portrait-1.jpg', 'portrait-2.jpg']
const portrait = fixture('portrait-1.jpg')

async function pixel(jpeg: Buffer, x: number, y: number) {
	const { data, info } = await sharp(jpeg)
		.raw()
		.toBuffer({ resolveWithObject: true })
	const i = (y * info.width + x) * info.channels
	return [data[i]!, data[i + 1]!, data[i + 2]!]
}

async function normalized(input: Buffer) {
	const result = await normalizePassportPhoto(input)
	if (!result.ok) throw new Error(`Expected success, got: ${result.message}`)
	return result.jpeg
}

async function facesIn(jpeg: Buffer) {
	const { data, info } = await sharp(jpeg)
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	return detectFaces({
		data,
		width: info.width,
		height: info.height,
		channels: 3,
	})
}

async function warningsFor(input: Buffer): Promise<PhotoWarning[]> {
	const result = await normalizePassportPhoto(input)
	if (!result.ok) throw new Error(`Expected success, got: ${result.message}`)
	return result.warnings
}

async function refusal(input: Buffer) {
	const result = await normalizePassportPhoto(input)
	return result.ok ? 'accepted' : result.message
}

describe('normalizePassportPhoto', () => {
	it.each(portraits)(
		'crops %s to a 413x531 JPEG around the face',
		async name => {
			const jpeg = await normalized(fixture(name))

			const meta = await sharp(jpeg).metadata()
			expect(meta.format).toBe('jpeg')
			expect([meta.width, meta.height]).toEqual([413, 531])

			const [face] = await facesIn(jpeg)
			const eyeX = (face!.rightEye.x + face!.leftEye.x) / 2
			const eyeY = (face!.rightEye.y + face!.leftEye.y) / 2
			expect(Math.abs(eyeX - 413 / 2)).toBeLessThan(25)
			expect(eyeY / 531).toBeGreaterThan(0.3)
			expect(eyeY / 531).toBeLessThan(0.5)
		},
	)

	it('finds the face when it is off to one side of a wide photo', async () => {
		const input = await sharp(portrait)
			.extend({ right: 1400, background: '#d0d0d0' })
			.jpeg()
			.toBuffer()
		const [face] = await facesIn(await normalized(input))
		expect(Math.abs(face!.x + face!.width / 2 - 413 / 2)).toBeLessThan(40)
	})

	it('puts a cut-out PNG on white instead of black', async () => {
		// Background removed: only an oval around the head and shoulders is left.
		const [face] = await facesIn(portrait)
		const meta = await sharp(portrait).metadata()
		const oval = Buffer.from(
			`<svg xmlns="http://www.w3.org/2000/svg" width="${meta.width}" height="${meta.height}">
				<ellipse cx="${face!.x + face!.width / 2}" cy="${face!.y + face!.height / 2}"
					rx="${face!.width * 0.75}" ry="${face!.height * 0.75}"/>
			</svg>`,
		)
		const input = await sharp(portrait)
			.ensureAlpha()
			.composite([{ input: oval, blend: 'dest-in' }])
			.png()
			.toBuffer()
		expect((await sharp(input).metadata()).hasAlpha).toBe(true)

		const [r, g, b] = await pixel(await normalized(input), 5, 5)
		expect(Math.min(r, g, b)).toBeGreaterThan(245)
	})

	it('turns a sideways phone photo upright from its EXIF orientation', async () => {
		// Stored turned a quarter left, flagged "rotate 90° clockwise to view".
		const sideways = await sharp(portrait).rotate(-90).jpeg().toBuffer()
		const flagged = await sharp(sideways)
			.withMetadata({ orientation: 6 })
			.jpeg()
			.toBuffer()

		expect(await refusal(sideways)).toBe(PHOTO_MESSAGES.noFace)
		expect(await refusal(flagged)).toBe('accepted')
	})

	it('handles a full-resolution phone photo', async () => {
		const input = await sharp(portrait)
			.resize(3024, 3780)
			.jpeg({ quality: 95 })
			.toBuffer()
		expect((await sharp(await normalized(input)).metadata()).width).toBe(413)
	})

	it('removes metadata such as GPS position', async () => {
		const input = await sharp(portrait)
			.withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '9/1 1/1 0/1' } })
			.jpeg()
			.toBuffer()
		expect((await sharp(input).metadata()).exif).toBeDefined()

		const jpeg = await normalized(input)
		expect((await sharp(jpeg).metadata()).exif).toBeUndefined()
	})

	it('refuses a photo with no face in it', async () => {
		const input = await sharp({
			create: { width: 1200, height: 1600, channels: 3, background: '#e8e8ec' },
		})
			.composite([
				{
					input: Buffer.from(
						'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><ellipse cx="300" cy="300" rx="240" ry="300" fill="#b07850"/></svg>',
					),
					top: 300,
					left: 300,
				},
			])
			.jpeg()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_MESSAGES.noFace)
	})

	it('refuses a face covered from below the eyes', async () => {
		const [face] = await facesIn(portrait)
		const paper = await sharp({
			create: {
				width: Math.round(face!.width * 1.4),
				height: Math.round(face!.height),
				channels: 3,
				background: '#f4f4f0',
			},
		})
			.png()
			.toBuffer()
		const input = await sharp(portrait)
			.composite([
				{
					input: paper,
					left: Math.round(face!.x - face!.width * 0.2),
					top: Math.round(face!.y + face!.height * 0.3),
				},
			])
			.jpeg()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_MESSAGES.noFace)
	})

	it('refuses a photo of more than one person', async () => {
		expect(await refusal(fixture('group.jpg'))).toBe(PHOTO_MESSAGES.manyFaces)
	})

	it('refuses a photo with the top of the head cut off', async () => {
		const [face] = await facesIn(portrait)
		const meta = await sharp(portrait).metadata()
		const top = Math.round(face!.y + face!.height * 0.05)
		const input = await sharp(portrait)
			.extract({ left: 0, top, width: meta.width!, height: meta.height! - top })
			.jpeg()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_MESSAGES.cutOff)
	})

	it('refuses a face too small to print', async () => {
		const input = await sharp(portrait).resize(240).jpeg().toBuffer()
		expect(await refusal(input)).toBe(PHOTO_MESSAGES.tooSmall)
	})

	it('refuses a black photo', async () => {
		const input = await sharp({
			create: { width: 1280, height: 720, channels: 3, background: '#050505' },
		})
			.jpeg()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_PROBLEM_MESSAGES.blank)
	})

	it('refuses a blank white photo', async () => {
		const input = await sharp({
			create: { width: 1280, height: 720, channels: 3, background: '#ffffff' },
		})
			.png()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_PROBLEM_MESSAGES.blank)
	})

	it('refuses a photo that lost its colour planes', async () => {
		// Decoding YUV with the colour planes zeroed instead of neutral: red and
		// blue go to nothing and green rises by about 135.
		const input = await sharp(portrait)
			.recomb([
				[0.299, 0.587, 0.114],
				[0.299, 0.587, 0.114],
				[0.299, 0.587, 0.114],
			])
			.linear([1, 1, 1], [-179, 135, -227])
			.jpeg()
			.toBuffer()
		expect(await refusal(input)).toBe(PHOTO_PROBLEM_MESSAGES.green)
	})

	it('refuses a file that is not an image', async () => {
		expect(await refusal(Buffer.from('not an image'))).toBe(
			PHOTO_MESSAGES.unreadable,
		)
	})

	it('refuses a truncated JPEG', async () => {
		expect(await refusal(portrait.subarray(0, portrait.length / 3))).toBe(
			PHOTO_MESSAGES.unreadable,
		)
	})

	describe('warnings', () => {
		it.each(portraits)('has none for a clear photo (%s)', async name => {
			expect(await warningsFor(fixture(name))).toEqual([])
		})

		it.each(portraits)('keeps a slightly soft photo clean (%s)', async name => {
			const input = await sharp(fixture(name)).blur(0.6).jpeg().toBuffer()
			expect(await warningsFor(input)).toEqual([])
		})

		it.each(portraits)('flags a blurry photo (%s)', async name => {
			const input = await sharp(fixture(name)).blur(2).jpeg().toBuffer()
			expect(await warningsFor(input)).toEqual(['blurry'])
		})

		it.each(portraits)(
			'keeps a moderately dark photo clean (%s)',
			async name => {
				const input = await sharp(fixture(name))
					.linear(0.5, 0)
					.jpeg()
					.toBuffer()
				expect(await warningsFor(input)).toEqual([])
			},
		)

		it('flags an underexposed face', async () => {
			const input = await sharp(fixture('portrait-2.jpg'))
				.linear(0.3, 0)
				.jpeg()
				.toBuffer()
			expect(await warningsFor(input)).toContain('dark')
		})

		it.each(portraits)('flags a washed-out face (%s)', async name => {
			const input = await sharp(fixture(name)).linear(1.3, 60).jpeg().toBuffer()
			expect(await warningsFor(input)).toContain('bright')
		})
	})

	it('falls back to a centre crop when face detection is unavailable', async () => {
		vi.resetModules()
		vi.doMock('~/utils/face-detection.server', () => ({
			detectFaces: () => Promise.reject(new Error('model missing')),
		}))
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			const { normalizePassportPhoto: withoutModel } = await import(
				'~/utils/passport-photo.server'
			)
			const result = await withoutModel(portrait)
			expect(result.ok).toBe(true)
			expect(error).toHaveBeenCalled()
		} finally {
			vi.doUnmock('~/utils/face-detection.server')
			error.mockRestore()
		}
	})
})
