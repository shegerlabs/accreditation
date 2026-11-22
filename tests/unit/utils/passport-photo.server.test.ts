// @vitest-environment node
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { PHOTO_PROBLEM_MESSAGES } from '~/utils/passport-photo'
import { normalizePassportPhoto } from '~/utils/passport-photo.server'

/** A head-and-shoulders shape: skin-toned face and dark clothing. */
function portraitSvg(width: number, height: number, background: string) {
	return Buffer.from(`
		<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
			${background === 'none' ? '' : `<rect width="100%" height="100%" fill="${background}"/>`}
			<ellipse cx="${width / 2}" cy="${height * 0.4}" rx="${width * 0.2}" ry="${height * 0.2}" fill="#b07850"/>
			<rect x="${width * 0.2}" y="${height * 0.65}" width="${width * 0.6}" height="${height * 0.35}" fill="#202a40"/>
		</svg>`)
}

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

describe('normalizePassportPhoto', () => {
	it('crops a normal photo to a 413x531 JPEG', async () => {
		const input = await sharp(portraitSvg(1200, 1600, '#e8e8ec'))
			.jpeg()
			.toBuffer()
		const jpeg = await normalized(input)

		const meta = await sharp(jpeg).metadata()
		expect(meta.format).toBe('jpeg')
		expect(meta.width).toBe(413)
		expect(meta.height).toBe(531)
	})

	it('puts a cut-out PNG on white instead of black', async () => {
		const input = await sharp(portraitSvg(1200, 1600, 'none')).png().toBuffer()
		expect((await sharp(input).metadata()).hasAlpha).toBe(true)

		const jpeg = await normalized(input)
		const [r, g, b] = await pixel(jpeg, 5, 5)
		expect(Math.min(r, g, b)).toBeGreaterThan(245)
	})

	it('turns a sideways phone photo upright from its EXIF orientation', async () => {
		// Stored landscape, red on top and blue below, flagged "rotate 90° clockwise".
		const input = await sharp({
			create: { width: 1600, height: 1200, channels: 3, background: '#0000ff' },
		})
			.composite([
				{
					input: { create: { width: 1600, height: 600, channels: 3, background: '#ff0000' } },
					top: 0,
					left: 0,
				},
			])
			.jpeg()
			.withMetadata({ orientation: 6 })
			.toBuffer()

		const jpeg = await normalized(input)
		const meta = await sharp(jpeg).metadata()
		expect([meta.width, meta.height]).toEqual([413, 531])
		// After the turn, the top of the stored image is on the right.
		const [rightR, , rightB] = await pixel(jpeg, 400, 265)
		const [leftR, , leftB] = await pixel(jpeg, 10, 265)
		expect(rightR).toBeGreaterThan(200)
		expect(rightB).toBeLessThan(60)
		expect(leftB).toBeGreaterThan(200)
		expect(leftR).toBeLessThan(60)
	})

	it('handles a full-resolution phone photo', async () => {
		const input = await sharp(portraitSvg(4284, 5712, '#dcdce0'))
			.jpeg({ quality: 95 })
			.toBuffer()
		const jpeg = await normalized(input)
		expect((await sharp(jpeg).metadata()).width).toBe(413)
	})

	it('removes metadata such as GPS position', async () => {
		const input = await sharp(portraitSvg(1200, 1600, '#e8e8ec'))
			.jpeg()
			.withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '9/1 1/1 0/1' } })
			.toBuffer()
		expect((await sharp(input).metadata()).exif).toBeDefined()

		const jpeg = await normalized(input)
		expect((await sharp(jpeg).metadata()).exif).toBeUndefined()
	})

	it('refuses a black photo', async () => {
		const input = await sharp({
			create: { width: 1280, height: 720, channels: 3, background: '#050505' },
		})
			.jpeg()
			.toBuffer()
		expect(await normalizePassportPhoto(input)).toEqual({
			ok: false,
			message: PHOTO_PROBLEM_MESSAGES.blank,
		})
	})

	it('refuses a blank white photo', async () => {
		const input = await sharp({
			create: { width: 1280, height: 720, channels: 3, background: '#ffffff' },
		})
			.png()
			.toBuffer()
		expect(await normalizePassportPhoto(input)).toEqual({
			ok: false,
			message: PHOTO_PROBLEM_MESSAGES.blank,
		})
	})

	it('refuses a photo that lost its colour planes', async () => {
		const input = await sharp(portraitSvg(1200, 1600, '#e8e8ec'))
			.recomb([
				[0, 0, 0],
				[0.299, 0.587, 0.114],
				[0, 0, 0],
			])
			.jpeg()
			.toBuffer()
		expect(await normalizePassportPhoto(input)).toEqual({
			ok: false,
			message: PHOTO_PROBLEM_MESSAGES.green,
		})
	})

	it('refuses a file that is not an image', async () => {
		const result = await normalizePassportPhoto(Buffer.from('not an image'))
		expect(result.ok).toBe(false)
	})

	it('refuses a truncated JPEG', async () => {
		const full = await sharp(portraitSvg(1200, 1600, '#e8e8ec'))
			.jpeg()
			.toBuffer()
		const result = await normalizePassportPhoto(full.subarray(0, full.length / 3))
		expect(result.ok).toBe(false)
	})
})
