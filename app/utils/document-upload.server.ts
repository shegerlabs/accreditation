import { validateDocumentFile, validatePhotoFile } from './file-validation.server'
import { normalizePassportPhoto } from './passport-photo.server'

export type PreparedDocument =
	| { ok: true; blob: Buffer; contentType: string; extension: string }
	| { ok: false; message: string }

/**
 * Checks an uploaded document's real type and, for photos, replaces it with
 * the server-cropped 35x45mm JPEG that gets stored.
 */
export async function prepareUploadedDocument(
	file: File,
	documentType: string,
): Promise<PreparedDocument> {
	const blob = Buffer.from(await file.arrayBuffer())

	if (documentType !== 'PHOTO') {
		const validation = await validateDocumentFile(blob, file.type)
		if (!validation.valid) {
			return { ok: false, message: validation.error ?? 'Invalid file type' }
		}
		return {
			ok: true,
			blob,
			contentType: file.type,
			extension: file.name.split('.').pop() ?? '',
		}
	}

	const validation = await validatePhotoFile(blob, file.type)
	if (!validation.valid) {
		return { ok: false, message: validation.error ?? 'Invalid file type' }
	}
	const photo = await normalizePassportPhoto(blob)
	if (!photo.ok) return photo
	return {
		ok: true,
		blob: photo.jpeg,
		contentType: 'image/jpeg',
		extension: 'jpg',
	}
}
