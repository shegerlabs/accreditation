import { json, type ActionFunctionArgs } from '@remix-run/node'
import { requireUserWithRoles } from '~/utils/auth.server'
import { validateCSRF } from '~/utils/csrf.server'
import { prepareUploadedDocument } from '~/utils/document-upload.server'
import {
	PHOTO_MAX_UPLOAD_MB,
	type PhotoCheckResult,
} from '~/utils/passport-photo'
import { PHOTO_WARNINGS } from '~/utils/passport-photo.server'

/**
 * Runs the registration photo checks as soon as a photo is chosen, so the
 * registrant sees the stored crop and any problem before filling in the rest
 * of the form. Nothing is saved; the form's own submit checks again.
 */
export async function action({ request }: ActionFunctionArgs) {
	await requireUserWithRoles(request, ['user', 'focal'])
	const formData = await request.formData()
	await validateCSRF(formData, request.headers)

	const photo = formData.get('photo')
	if (!(photo instanceof File) || photo.size === 0) {
		return result({ ok: false, message: 'Choose a photo first.' }, 400)
	}
	if (photo.size > PHOTO_MAX_UPLOAD_MB * 1024 * 1024) {
		return result({
			ok: false,
			message: `File size must be less than ${PHOTO_MAX_UPLOAD_MB}MB`,
		})
	}
	if (!['image/png', 'image/jpeg'].includes(photo.type)) {
		return result({ ok: false, message: 'Please choose a JPG or PNG photo.' })
	}

	const prepared = await prepareUploadedDocument(photo, 'PHOTO')
	if (!prepared.ok) return result(prepared)

	return result({
		ok: true,
		preview: `data:image/jpeg;base64,${prepared.blob.toString('base64')}`,
		warnings: prepared.warnings.map(warning => PHOTO_WARNINGS[warning]),
	})
}

function result(body: PhotoCheckResult, status = 200) {
	return json(body, { status })
}
