// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PHOTO_MESSAGES, PHOTO_WARNINGS } from '~/utils/passport-photo.server'

vi.mock('~/utils/auth.server', () => ({
	requireUserWithRoles: vi.fn(async () => ({ id: 'user-1' })),
}))
// Importing the real client connects to the database straight away.
vi.mock('~/utils/db.server', () => ({ prisma: {} }))
vi.mock('~/utils/settings.server', async importOriginal => {
	const actual =
		await importOriginal<typeof import('~/utils/settings.server')>()
	return {
		...actual,
		getSetting: vi.fn(
			async (key: keyof typeof actual.DefaultSettings) =>
				actual.DefaultSettings[key].value,
		),
	}
})
vi.mock('~/utils/csrf.server', () => ({
	validateCSRF: vi.fn(async () => {}),
}))

const { action } = await import('~/routes/resources+/photo-check')
const { requireUserWithRoles } = await import('~/utils/auth.server')

const portrait = readFileSync(
	path.join(process.cwd(), 'tests/fixtures/photos/portrait-1.jpg'),
)

async function check(file?: File) {
	const body = new FormData()
	if (file) body.append('photo', file)
	const request = new Request('http://localhost/resources/photo-check', {
		method: 'POST',
		body,
	})
	const response = await action({ request, params: {}, context: {} })
	return { status: response.status, body: await response.json() }
}

const jpeg = (bytes: Buffer, name = 'me.jpg') =>
	new File([bytes], name, { type: 'image/jpeg' })

describe('photo check endpoint', () => {
	beforeEach(() => vi.mocked(requireUserWithRoles).mockClear())

	it('requires a registration user', async () => {
		await check(jpeg(portrait))
		expect(requireUserWithRoles).toHaveBeenCalledWith(expect.any(Request), [
			'user',
			'focal',
		])
	})

	it('returns the stored crop for a good photo', async () => {
		const { status, body } = await check(jpeg(portrait))
		expect(status).toBe(200)
		if (!body.ok) throw new Error(`Expected success, got: ${body.message}`)
		expect(body.warnings).toEqual([])

		const preview = Buffer.from(body.preview.split(',')[1], 'base64')
		const meta = await sharp(preview).metadata()
		expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 413, 531])
	})

	it('returns warnings as messages', async () => {
		const blurry = await sharp(portrait).blur(2).jpeg().toBuffer()
		const { body } = await check(jpeg(blurry))
		expect(body).toMatchObject({ ok: true, warnings: [PHOTO_WARNINGS.blurry] })
	})

	it('returns the refusal message for a photo with no face', async () => {
		const blank = await sharp({
			create: { width: 800, height: 1000, channels: 3, background: '#c8a070' },
		})
			.composite([
				{
					input: Buffer.from(
						'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><circle cx="200" cy="200" r="180" fill="#333"/></svg>',
					),
					top: 200,
					left: 200,
				},
			])
			.jpeg()
			.toBuffer()
		const { body } = await check(jpeg(blank))
		expect(body).toEqual({ ok: false, message: PHOTO_MESSAGES.noFace })
	})

	it('refuses a file that is not JPG or PNG', async () => {
		const { body } = await check(
			new File([portrait], 'me.gif', { type: 'image/gif' }),
		)
		expect(body.ok).toBe(false)
	})

	it('refuses a missing file', async () => {
		const { status, body } = await check()
		expect(status).toBe(400)
		expect(body.ok).toBe(false)
	})
})
