import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
	asksForIdNumber,
	checkIdentityDocument,
	identityDocumentToStore,
	isSupportStaffType,
	telephoneSchema,
} from '~/utils/registration-rules'

const ZA = 'country-za'
const KE = 'country-ke'
const expiry = new Date('2030-01-01')

const schema = z
	.object({
		identityDocumentType: z.enum(['PASSPORT', 'NATIONAL_ID']),
		countryOfIssueId: z.string().optional(),
		passportExpiry: z.date().optional(),
	})
	.superRefine((data, ctx) => checkIdentityDocument(data, ctx, ZA))

const errorsFor = (data: unknown) => {
	const result = schema.safeParse(data)
	return result.success ? [] : result.error.issues.map(issue => issue.path[0])
}

describe('identity document', () => {
	it('asks only for an ID number with a national ID', () => {
		expect(errorsFor({ identityDocumentType: 'NATIONAL_ID' })).toEqual([])
		expect(asksForIdNumber('NATIONAL_ID', undefined, ZA)).toBe(true)
	})

	it('requires a country of issue for a passport', () => {
		expect(errorsFor({ identityDocumentType: 'PASSPORT' })).toEqual([
			'countryOfIssueId',
		])
	})

	it('asks for an ID number, and no expiry, with a South African passport', () => {
		expect(
			errorsFor({ identityDocumentType: 'PASSPORT', countryOfIssueId: ZA }),
		).toEqual([])
		expect(asksForIdNumber('PASSPORT', ZA, ZA)).toBe(true)
	})

	it('asks for a passport number and expiry with any other passport', () => {
		expect(asksForIdNumber('PASSPORT', KE, ZA)).toBe(false)
		expect(
			errorsFor({ identityDocumentType: 'PASSPORT', countryOfIssueId: KE }),
		).toEqual(['passportExpiry'])
		expect(
			errorsFor({
				identityDocumentType: 'PASSPORT',
				countryOfIssueId: KE,
				passportExpiry: expiry,
			}),
		).toEqual([])
	})

	it('stores an ID number as a South African national ID', () => {
		const stored = {
			identityDocumentType: 'NATIONAL_ID',
			countryOfIssueId: ZA,
			passportExpiry: null,
		}
		expect(
			identityDocumentToStore({ identityDocumentType: 'NATIONAL_ID' }, ZA),
		).toEqual(stored)
		expect(
			identityDocumentToStore(
				{
					identityDocumentType: 'PASSPORT',
					countryOfIssueId: ZA,
					passportExpiry: expiry,
				},
				ZA,
			),
		).toEqual(stored)
	})

	it('stores any other passport with its country of issue and expiry', () => {
		expect(
			identityDocumentToStore(
				{
					identityDocumentType: 'PASSPORT',
					countryOfIssueId: KE,
					passportExpiry: expiry,
				},
				ZA,
			),
		).toEqual({
			identityDocumentType: 'PASSPORT',
			countryOfIssueId: KE,
			passportExpiry: expiry,
		})
	})
})

describe('telephone', () => {
	it('is required', () => {
		expect(telephoneSchema.safeParse(undefined).success).toBe(false)
	})

	it.each([
		['+27 82 123 4567', '+27821234567'],
		['+251 (91) 123-4567', '+251911234567'],
		['0027 82 123 4567', '+27821234567'],
	])('accepts %s', (input, stored) => {
		expect(telephoneSchema.parse(input)).toBe(stored)
	})

	it.each(['082 123 4567', '821234567', '+27', '+27 82 abc 4567'])(
		'rejects %s, which has no country code or is not a number',
		input => {
			expect(telephoneSchema.safeParse(input).success).toBe(false)
		},
	)
})

describe('support staff job title', () => {
	it('recognises the participant types whatever their casing', () => {
		expect(isSupportStaffType('Support Staff')).toBe(true)
		expect(isSupportStaffType('Interpreter')).toBe(true)
		expect(isSupportStaffType(' translator ')).toBe(true)
		expect(isSupportStaffType('Translator')).toBe(true)
		expect(isSupportStaffType('Media')).toBe(false)
		expect(isSupportStaffType(undefined)).toBe(false)
	})
})
