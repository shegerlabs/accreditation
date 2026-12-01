import { z } from 'zod'

// Rules shared by the registration form and the form that edits a registration.

export const SOUTH_AFRICA_CODE = 'ZA'

type IdentityDocument = {
	identityDocumentType: 'PASSPORT' | 'NATIONAL_ID'
	countryOfIssueId?: string
	passportExpiry?: Date
}

/**
 * South Africans are screened by ID number: a national ID is only accepted
 * from them, and a South African passport holder gives the ID number instead
 * of the passport number.
 */
export function asksForIdNumber(
	identityDocumentType: string | undefined,
	countryOfIssueId: string | undefined,
	southAfricaId: string | null,
) {
	return (
		identityDocumentType === 'NATIONAL_ID' ||
		(southAfricaId !== null && countryOfIssueId === southAfricaId)
	)
}

export function checkIdentityDocument(
	data: IdentityDocument,
	ctx: z.RefinementCtx,
	southAfricaId: string | null,
) {
	if (data.identityDocumentType !== 'PASSPORT') return

	if (!data.countryOfIssueId) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: 'Country of Issue is required',
			path: ['countryOfIssueId'],
		})
		return
	}

	const idNumber = asksForIdNumber(
		data.identityDocumentType,
		data.countryOfIssueId,
		southAfricaId,
	)
	if (!idNumber && !data.passportExpiry) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: 'Passport Expiry is required',
			path: ['passportExpiry'],
		})
	}
}

/**
 * The identity columns to save. An ID number is stored as a national ID issued
 * by South Africa, without an expiry date, whichever way it was entered.
 */
export function identityDocumentToStore(
	data: IdentityDocument,
	southAfricaId: string | null,
) {
	const idNumber = asksForIdNumber(
		data.identityDocumentType,
		data.countryOfIssueId,
		southAfricaId,
	)
	return idNumber
		? {
				identityDocumentType: 'NATIONAL_ID' as const,
				countryOfIssueId: southAfricaId,
				passportExpiry: null,
			}
		: {
				identityDocumentType: 'PASSPORT' as const,
				countryOfIssueId: data.countryOfIssueId ?? null,
				passportExpiry: data.passportExpiry ?? null,
			}
}

export const PHONE_PLACEHOLDER = '+27 82 123 4567'

/** Stored without spacing, e.g. +27821234567. A leading 00 is read as +. */
export const telephoneSchema = z
	.string({ required_error: 'Phone Number is required' })
	.transform(value => value.replace(/[\s().-]/g, '').replace(/^00/, '+'))
	.refine(value => /^\+[1-9]\d{6,14}$/.test(value), {
		message: `Enter the number with its country code, e.g. ${PHONE_PLACEHOLDER}`,
	})

// The parliament's own support staff, interpreters and translators each register under
// their own participant type, which is also their job title.
const FIXED_JOB_TITLE_TYPES = ['support staff', 'interpreter', 'translator']

export function isSupportStaffType(typeName: string | undefined) {
	return (
		typeName !== undefined &&
		FIXED_JOB_TITLE_TYPES.includes(typeName.trim().toLowerCase())
	)
}
