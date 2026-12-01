import { prisma } from '~/utils/db.server'
import {
	SOUTH_AFRICA_CODE,
	isSupportStaffType,
} from '~/utils/registration-rules'

/**
 * The country lists for the registration forms. Issuing organisations (African
 * Union, United Nations) are offered only as a country of issue.
 */
export async function getCountryOptions() {
	const all = await prisma.country.findMany({
		select: { id: true, name: true, code: true, issuerOnly: true },
		orderBy: { name: 'asc' },
	})
	const pick = ({ id, name }: (typeof all)[number]) => ({ id, name })
	return {
		countries: all.filter(country => !country.issuerOnly).map(pick),
		issuingCountries: all.map(pick),
		southAfricaId:
			all.find(c => c.code === SOUTH_AFRICA_CODE && !c.issuerOnly)?.id ?? null,
	}
}

export async function getSouthAfricaId() {
	const southAfrica = await prisma.country.findFirst({
		where: { code: SOUTH_AFRICA_CODE, issuerOnly: false },
		select: { id: true },
	})
	return southAfrica?.id ?? null
}

/** The participant type's name when it fixes the job title, otherwise null. */
export async function getFixedJobTitle(participantTypeId: string) {
	const type = await prisma.participantType.findUnique({
		where: { id: participantTypeId },
		select: { name: true },
	})
	return type && isSupportStaffType(type.name) ? type.name : null
}
