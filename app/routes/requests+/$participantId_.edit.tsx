import { useForm } from '@conform-to/react'
import { getZodConstraint, parseWithZod } from '@conform-to/zod'
import { createId as cuid } from '@paralleldrive/cuid2'
import { Action, RequestStatus } from '@prisma/client'
import {
	ActionFunctionArgs,
	json,
	LoaderFunctionArgs,
} from '@remix-run/node'
import {
	useActionData,
	useLoaderData,
} from '@remix-run/react'
import { AlertCircle, Camera, Eye, FileText, Image as ImageIcon } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { AuthenticityTokenInput } from 'remix-utils/csrf/react'
import { HoneypotInputs } from 'remix-utils/honeypot/react'
import { z } from 'zod'
import { DatePickerField } from '~/components/conform/DatePickerField'
import { CameraFileInputField } from '~/components/conform/CameraFileInputField'
import {
	photoCheckPreview,
	PhotoCheckStatus,
	usePhotoCheck,
} from '~/components/photo-check'
import { PHOTO_MAX_UPLOAD_MB } from '~/utils/passport-photo'
import { FileInputField } from '~/components/conform/FileInputField'
import { InputField } from '~/components/conform/InputField'
import { SelectField } from '~/components/conform/SelectField'
import { Requirements } from '~/components/requirements'
import { ErrorList, Field, FieldError } from '~/components/forms'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from '~/components/ui/dialog'
import {
	Card,
	CardContent,
} from '~/components/ui/card'
import { Input } from '~/components/ui/input'
import { Label } from '~/components/ui/label'
import { requireUserWithRoles } from '~/utils/auth.server'
import { validateCSRF } from '~/utils/csrf.server'
import { prisma } from '~/utils/db.server'
import { prepareUploadedDocument } from '~/utils/document-upload.server'
import { checkHoneypot } from '~/utils/honeypot.server'
import {
	getDomainUrl,
	getParticipantDocumentFileSrc,
	invariantResponse,
	useIsPending,
} from '~/utils/misc'
import { uploadFile } from '~/utils/storage.server'
import { redirectWithToast } from '~/utils/toast.server'
import { getSetting, SettingKeys } from '~/utils/settings.server'
import { xssTransform } from '~/utils/validations'
import {
	PHONE_PLACEHOLDER,
	asksForIdNumber,
	checkIdentityDocument,
	identityDocumentToStore,
	isSupportStaffType,
	telephoneSchema,
} from '~/utils/registration-rules'
import {
	getCountryOptions,
	getFixedJobTitle,
	getSouthAfricaId,
} from '~/utils/registration-rules.server'
import { getAllowedParticipantTypes, validateQuotaForTypeChange } from '~/utils/quota.server'
import { NOT_REGISTRABLE_MESSAGE, isRegistrableType } from '~/utils/event-participant-types.server'
import { sendParticipantEmail } from '~/utils/participant-email.server'
import { processParticipant } from '~/utils/workflow.server'
import { FormCard } from '~/components/form-card'

// Photos have their own, larger limit: PHOTO_MAX_UPLOAD_MB
const DOCUMENT_MAX_UPLOAD_MB = 3

const DOCUMENT_TYPES = ['PASSPORT', 'PHOTO', 'LETTER'] as const
const REQUIRED_DOCUMENT_TYPES = ['PASSPORT', 'PHOTO']
const OPTIONAL_DOCUMENT_TYPES = ['LETTER']

function documentTypeLabel(documentType: string) {
	switch (documentType) {
		case 'PASSPORT':
			return 'ID/Passport'
		case 'PHOTO':
			return 'Photo'
		case 'LETTER':
			return 'Invitation Letter'
		default:
			return documentType
	}
}

const AttachmentFieldSetSchema = z
	.object({
		id: z.string().optional(),
		file: z.instanceof(File).optional(),
		altText: z.string().optional(),
		documentType: z.enum(DOCUMENT_TYPES),
	})
	.superRefine((data, ctx) => {
		if (!data.file) return

		const isPhoto = data.documentType === 'PHOTO'
		const maxMB = isPhoto ? PHOTO_MAX_UPLOAD_MB : DOCUMENT_MAX_UPLOAD_MB
		if (data.file.size > maxMB * 1024 * 1024) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `File size must be less than ${maxMB}MB`,
				path: ['file'],
			})
		}

		const allowedTypes = isPhoto
			? ['image/png', 'image/jpeg']
			: ['image/png', 'image/jpeg', 'application/pdf']

		if (!allowedTypes.includes(data.file.type)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: isPhoto
					? 'Only PNG or JPG files are allowed for photos'
					: 'Only PNG, JPG, or PDF files are allowed',
				path: ['file'],
			})
		}
	})
	.refine(
		data =>
			OPTIONAL_DOCUMENT_TYPES.includes(data.documentType) ||
			Boolean(data.id) ||
			Boolean(data.file?.size),
		{
			message: 'A file must be attached',
			path: ['file'],
		},
	)

type AttachmentFieldSet = z.infer<typeof AttachmentFieldSetSchema>

export function attachmentHasFile(
	attachment: AttachmentFieldSet,
): attachment is AttachmentFieldSet & {
	file: NonNullable<AttachmentFieldSet['file']>
} {
	return Boolean(attachment.file?.size && attachment.file.size > 0)
}

export function attachmentHasId(
	attachment: AttachmentFieldSet,
): attachment is AttachmentFieldSet & {
	id: NonNullable<AttachmentFieldSet['id']>
} {
	return attachment.id != null
}

export const EditParticipantSchema = z
	.object({
		// General Info
		participantId: z.string(),
		tenantId: z.string({ required_error: 'Tenant is required' }),
		eventId: z.string({ required_error: 'Event is required' }),
		participantTypeId: z.string({
			required_error: 'Participant Type is required',
		}),
		gender: z.enum(['MALE', 'FEMALE']),
		titleId: z.string(
			{
				required_error: 'Title is required',
			},
		),
		firstName: z
			.string({ required_error: 'First Name is required' })
			.transform(xssTransform),
		familyName: z
			.string({ required_error: 'Family Name is required' })
			.transform(xssTransform),
		// IMPORTANT: Use .refine() instead of .max() for date comparisons.
		// .max(new Date()) is evaluated once at module load time (server startup),
		// causing stale date comparisons if the server runs for days/weeks.
		// .refine() evaluates the date at validation time (each request).
		dateOfBirth: z
			.date({ required_error: 'Date of Birth is required' })
			.refine((date) => date <= new Date(), {
				message: 'Date of Birth cannot be in the future',
			}),
		nationalityId: z.string({ required_error: 'Nationality is required' }),
		identityDocumentType: z.enum(['PASSPORT', 'NATIONAL_ID'], {
			required_error: 'ID type is required',
		}),
		// Required for passports; see editParticipantSchema below.
		countryOfIssueId: z.string().optional(),
		passportNumber: z
			.string({ required_error: 'ID/Passport Number is required' })
			.regex(/^[a-zA-Z0-9- ]+$/, { message: 'Invalid ID/passport number' })
			.transform(xssTransform)
			.transform(value => value?.replace(/[- ]/g, '') ?? '')
			.transform(value => value.toUpperCase()),
		// IMPORTANT: Use .refine() instead of .min() for date comparisons.
		// .min(new Date()) is evaluated once at module load time (server startup),
		// causing stale date comparisons if the server runs for days/weeks.
		// .refine() evaluates the date at validation time (each request).
		// Passport must be valid today or in the future (not expired).
		// Required only where a passport number is given; see editParticipantSchema.
		passportExpiry: z
			.date()
			.refine(
				(date) => {
					const today = new Date()
					today.setHours(0, 0, 0, 0)
					return date >= today
				},
				{ message: 'Passport must not be expired' },
			)
			.optional(),

		// Professional Info
		organization: z
			.string({ required_error: 'Organization is required' })
			.transform(xssTransform),
		jobTitle: z
			.string({ required_error: 'Job Title is required' })
			.transform(xssTransform),
		countryId: z.string({ required_error: 'Country is required' }),
		city: z
			.string({ required_error: 'City is required' })
			.transform(xssTransform),
		email: z
			.string()
			.email({ message: 'Email is invalid' })
			.min(3, { message: 'Email is too short' })
			.max(100, { message: 'Email is too long' })
			.transform(value => value.toLowerCase())
			.transform(xssTransform)
			.optional(),
		telephone: telephoneSchema,

		needsVisa: z.boolean().default(false),
		needsCarPass: z.boolean().default(false),
		needsCarFromOrganizer: z.boolean().default(false),

		// Documents
		documents: z.array(AttachmentFieldSetSchema),
	})
	.superRefine((data, ctx) => {
		// Validate all required documents are present
		const missingTypes = REQUIRED_DOCUMENT_TYPES.filter(
			type =>
				!data.documents.some(
					doc =>
						doc.documentType === type &&
						(Boolean(doc.id) || Boolean(doc.file?.size)),
				),
		)

		if (missingTypes.length > 0) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `Missing required documents: ${missingTypes
					.map(documentTypeLabel)
					.join(', ')}`,
				path: ['documents'],
			})
		}
	})

/**
 * The form's rules plus those for the identity document, which depend on
 * which country is South Africa.
 */
export function editParticipantSchema(southAfricaId: string | null) {
	return EditParticipantSchema.superRefine((data, ctx) =>
		checkIdentityDocument(data, ctx, southAfricaId),
	)
}

export async function loader({ params, request }: LoaderFunctionArgs) {
	const user = await requireUserWithRoles(request, ['user', 'focal'])
	const { participantId } = params

	const participant = await prisma.participant.findUnique({
		where: { id: participantId },
		include: {
			documents: true,
			participantType: { select: { id: true, name: true } },
			invitation: {
				select: {
					id: true,
					invitationConstraints: {
						select: {
							accessLevel: true,
							participantType: { select: { id: true, name: true } },
						},
					},
				},
			},
		},
	})

	invariantResponse(participant, 'Not Found', { status: 404 })
	invariantResponse(participant.userId === user.id, 'Unauthorized', {
		status: 403,
	})
	invariantResponse(participant.status === 'REJECTED', 'Can only edit rejected requests', {
		status: 403,
	})

	// Check if user has focal role
	const userWithRoles = await prisma.user.findUnique({
		where: { id: user.id },
		select: { roles: { select: { name: true } } },
	})
	const isFocal = userWithRoles?.roles.some(r => r.name === 'focal') ?? false

	// Load all lookup data
	const { countries, issuingCountries, southAfricaId } =
		await getCountryOptions()

	const titles = await prisma.title.findMany({
		orderBy: { name: 'asc' },
	})

	// Fetch max upload size from settings
	const maxUploadSizeMB = await getSetting<number>(
		SettingKeys.UPLOAD_MAX_IMAGE_SIZE_MB,
	)

	// Fetch allowed participant types based on invitation constraints
	const allowedParticipantTypes = await getAllowedParticipantTypes({
		invitationId: participant.invitationId,
		tenantId: participant.tenantId,
		eventId: participant.eventId,
		currentTypeId: participant.participantTypeId,
	})

	return json({
		participant: {
			id: participant.id,
			tenantId: participant.tenantId,
			eventId: participant.eventId,
			invitationId: participant.invitationId,
			participantTypeId: participant.participantTypeId,
			gender: participant.gender,
			titleId: participant.titleId,
			firstName: participant.firstName,
			familyName: participant.familyName,
			dateOfBirth: participant.dateOfBirth,
			nationalityId: participant.nationalityId,
			identityDocumentType: participant.identityDocumentType,
			passportNumber: participant.passportNumber,
			passportExpiry: participant.passportExpiry,
			countryOfIssueId: participant.countryOfIssueId,
			organization: participant.organization,
			jobTitle: participant.jobTitle,
			countryId: participant.countryId,
			city: participant.city,
			email: participant.email,
			telephone: participant.telephone,
			needsVisa: participant.needsVisa,
			needsCarPass: participant.needsCarPass,
			needsCarFromOrganizer: participant.needsCarFromOrganizer,
			documents: participant.documents.map(doc => ({
				id: doc.id,
				documentType: doc.documentType,
				altText: doc.altText,
			})),
			participantTypeName: participant.participantType.name,
			invitationConstraints: participant.invitation?.invitationConstraints ?? [],
		},
		countries,
		issuingCountries,
		southAfricaId,
		titles,
		isFocal,
		maxUploadSizeMB,
		allowedParticipantTypes,
	})
}

export async function action({ request, params }: ActionFunctionArgs) {
	const user = await requireUserWithRoles(request, ['user', 'focal'])
	const { participantId } = params
	invariantResponse(participantId, 'Participant not found', { status: 404 })

	const formData = await request.formData()
	checkHoneypot(formData)
	await validateCSRF(formData, request.headers)

	const southAfricaId = await getSouthAfricaId()

	const submission = await parseWithZod(formData, {
		schema: editParticipantSchema(southAfricaId).superRefine(async (data, ctx) => {
			// Verify participant exists and belongs to user
			const participant = await prisma.participant.findUnique({
				where: { id: participantId },
				select: {
					id: true,
					userId: true,
					status: true,
					passportNumber: true,
					email: true,
					invitationId: true,
					participantTypeId: true,
					attendClosedSession: true,
				},
			})

			if (!participant) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'Participant not found',
				})
				return
			}

			if (participant.userId !== user.id) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'Unauthorized',
				})
				return
			}

			if (participant.status !== RequestStatus.REJECTED) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'Can only edit rejected requests',
				})
				return
			}

			// Check passport uniqueness (excluding current participant)
			if (data.passportNumber !== participant.passportNumber) {
				const participantWithPassport = await prisma.participant.findFirst({
					where: {
						tenantId: data.tenantId,
						eventId: data.eventId,
						passportNumber: data.passportNumber,
						id: { not: participantId },
					},
				})

				if (participantWithPassport) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: 'A participant with this passport number already exists.',
						path: ['passportNumber'],
					})
					return
				}
			}

			// Check email uniqueness (excluding current participant)
			// Only check if email is provided and changed
			if (data.email && data.email !== participant.email) {
				const participantWithEmail = await prisma.participant.findFirst({
					where: {
						tenantId: data.tenantId,
						eventId: data.eventId,
						email: data.email,
						id: { not: participantId },
					},
				})

				if (participantWithEmail) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: 'There is already a participant with this email',
						path: ['email'],
					})
					return
				}
			}

			// Validate quota for the new type and access level
			// We need to check quota whether type changed or not, because access level might change
			const typeChanged = data.participantTypeId !== participant.participantTypeId
			if (typeChanged && !(await isRegistrableType(data.eventId, data.participantTypeId))) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: NOT_REGISTRABLE_MESSAGE,
					path: ['participantTypeId'],
				})
				return
			}

			// There is no meeting wishlist to edit: Closed Session access is kept
			// as it was, unless the type changed, which resets it.
			const newAttendClosedSession = typeChanged
				? false
				: participant.attendClosedSession

			// Only validate if there's an invitation (quota enforcement)
			if (participant.invitationId) {
				const quotaCheck = await validateQuotaForTypeChange({
					participantId: participant.id,
					invitationId: participant.invitationId,
					newParticipantTypeId: data.participantTypeId,
					newAttendClosedSession,
				})

				if (!quotaCheck.allowed) {
					// Add error at form level for visibility at top of form
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: quotaCheck.reason ?? 'Quota exceeded for the selected participant type.',
					})
					return
				}
			}
		}).transform(async ({ documents = [], ...data }, ctx) => {
			// Problems with a file go on that file's field, like other errors.
			const rejectDocument = (
				document: (typeof documents)[number],
				message: string,
			) => {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ['documents', documents.indexOf(document), 'file'],
					message,
				})
			}

			// Get existing documents to retrieve their fileNames
			const existingDocs = await prisma.participantDocument.findMany({
				where: {
					id: {
						in: documents
							.filter(attachmentHasId)
							.map(d => d.id)
							.filter(Boolean) as string[],
					},
				},
				select: {
					id: true,
					fileName: true,
				},
			})

			const existingDocsMap = new Map(
				existingDocs.map(doc => [doc.id, doc.fileName]),
			)

			// Process and validate updated documents
			const updatedDocuments = await Promise.all(
				documents.filter(attachmentHasId).map(async i => {
					if (attachmentHasFile(i)) {
						const prepared = await prepareUploadedDocument(
							i.file,
							i.documentType,
						)
						if (!prepared.ok) {
							rejectDocument(i, prepared.message)
							return z.NEVER
						}

						// Use existing fileName to overwrite the file in Azure
						const existingFileName = existingDocsMap.get(i.id!)
						return {
							id: i.id,
							altText: i.altText,
							contentType: prepared.contentType,
							blob: prepared.blob,
							fileName: existingFileName ?? i.id!, // Use existing fileName or document ID as fallback
							extension: prepared.extension,
						}
					} else {
						return { id: i.id }
					}
				}),
			)

			// Process and validate new documents
			const newDocuments = await Promise.all(
				documents
					.filter(attachmentHasFile)
					.filter(image => !image.id)
					.map(async image => {
						const prepared = await prepareUploadedDocument(
							image.file,
							image.documentType,
						)
						if (!prepared.ok) {
							rejectDocument(image, prepared.message)
							return z.NEVER
						}

						return {
							altText: `${image.file.name}`,
							contentType: prepared.contentType,
							documentType: image.documentType,
							blob: prepared.blob,
							fileName: cuid(),
							extension: prepared.extension,
						}
					}),
			)

			return {
				...data,
				updatedDocuments,
				newDocuments,
			}
		}),
		async: true,
	})

	if (submission.status !== 'success') {
		return json(
			{ result: submission.reply() },
			{ status: submission.status === 'error' ? 400 : 200 },
		)
	}

	const { updatedDocuments, newDocuments, participantId: _, ...formValues } = submission.value

	// Get Request Received step for this participant's workflow
	const requestReceived = await prisma.step.findFirstOrThrow({
		where: {
			name: 'Request Received',
			workflow: {
				tenantId: formValues.tenantId,
				eventId: formValues.eventId,
				participantTypeId: formValues.participantTypeId,
			},
		},
	})

	// Check if participant type changed - if so, reset meetings
	const originalParticipant = await prisma.participant.findUnique({
		where: { id: participantId },
		select: { participantTypeId: true },
	})
	const participantTypeChanged = originalParticipant?.participantTypeId !== formValues.participantTypeId

	// Update document metadata in database for replaced documents
	const documentsToUpdate = updatedDocuments.filter(doc => 'blob' in doc)
	for (const doc of documentsToUpdate) {
		await prisma.participantDocument.update({
			where: { id: doc.id },
			data: {
				contentType: doc.contentType,
				altText: doc.altText,
				extension: doc.extension,
			},
		})
	}

	// Update participant
	await prisma.participant.update({
		where: { id: participantId },
		data: {
			participantTypeId: formValues.participantTypeId,
			gender: formValues.gender,
			titleId: formValues.titleId,
			firstName: formValues.firstName!,
			familyName: formValues.familyName!,
			dateOfBirth: formValues.dateOfBirth,
			nationalityId: formValues.nationalityId,
			...identityDocumentToStore(formValues, southAfricaId),
			passportNumber: formValues.passportNumber,
			email: formValues.email ?? null,
			telephone: formValues.telephone,
			organization: formValues.organization!,
			jobTitle:
				(await getFixedJobTitle(formValues.participantTypeId)) ??
				formValues.jobTitle!,
			countryId: formValues.countryId,
			city: formValues.city!,
			needsVisa: formValues.needsVisa,
			needsCarPass: formValues.needsCarPass,
			needsCarFromOrganizer: formValues.needsCarFromOrganizer,
			...(participantTypeChanged && {
				wishList: null,
				attendClosedSession: false,
				attendExecutiveCouncilClosedSession: false,
			}),
			stepId: requestReceived.id,
			status: RequestStatus.PENDING,
			documents: {
				create: newDocuments.map(({ blob, ...attachment }) => attachment),
			},
		},
	})

	// Process through workflow
	await processParticipant(
		participantId,
		user.id,
		Action.APPROVE,
		'Request Updated and Resubmitted',
	)

	await processParticipant(
		participantId,
		user.id,
		Action.APPROVE,
		'Updated Request Reviewed',
	)

	void sendParticipantEmail({
		participantId,
		trigger: 'REQUEST_RECEIVED',
		triggeredById: user.id,
		portalUrl: getDomainUrl(request),
	})

	// Upload new documents to Azure
	const newAttachmentsPromises = newDocuments.map(attachment =>
		uploadFile({
			containerName: 'accreditation',
			directory: `participants/${participantId}`,
			fileName: attachment.fileName,
			extension: attachment.extension,
			blob: attachment.blob,
		}),
	)

	// Upload updated documents to Azure
	const updatedAttachmentsPromises = updatedDocuments
		.filter(doc => 'blob' in doc)
		.map(attachment =>
			uploadFile({
				containerName: 'accreditation',
				directory: `participants/${participantId}`,
				fileName: attachment.fileName!,
				extension: attachment.extension!,
				blob: attachment.blob!,
			}),
		)

	await Promise.all([...newAttachmentsPromises, ...updatedAttachmentsPromises])

	return redirectWithToast(`/requests/${participantId}`, {
		type: 'success',
		title: `Request Updated`,
		description: `Your request has been updated and resubmitted for review.`,
	})
}

// =============================================================================
// DOCUMENT UPLOAD FIELD COMPONENT
// =============================================================================
// This component MUST be defined outside the main component to prevent
// re-creation on every render, which would lose file input state.

function DocumentUploadField({
	documentFields,
	documentType,
	existingDocumentId,
}: {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	documentFields: any
	documentType: string
	existingDocumentId?: string
}) {
	const isPhoto = documentType === 'PHOTO'
	const [showPreview, setShowPreview] = useState(false)
	const [showCurrentPreview, setShowCurrentPreview] = useState(false)
	const fileInputRef = useRef<HTMLDivElement>(null)
	const photoCheck = usePhotoCheck(fileInputRef, isPhoto)
	const previewUrl = photoCheckPreview(photoCheck)
	const existingDocumentUrl = existingDocumentId
		? getParticipantDocumentFileSrc(existingDocumentId)
		: null

	// Get icon based on document type
	const getDocumentIcon = () => {
		switch (documentType) {
			case 'PHOTO':
				return Camera
			case 'PASSPORT':
				return ImageIcon
			case 'LETTER':
				return FileText
			default:
				return FileText
		}
	}

	const DocumentIcon = getDocumentIcon()

	const getDocumentTypeName = () => documentTypeLabel(documentType)

	// Get tooltip hint based on document type
	const getDocumentHint = () => {
		if (isPhoto) {
			return `JPG or PNG • Max size: ${PHOTO_MAX_UPLOAD_MB}MB • Just you, facing the camera, face uncovered`
		} else if (documentType === 'PASSPORT') {
			return `JPG, PNG, or PDF format • Max size: ${DOCUMENT_MAX_UPLOAD_MB}MB • Ensure all details are visible`
		} else {
			return `JPG, PNG, or PDF format • Max size: ${DOCUMENT_MAX_UPLOAD_MB}MB • Include stamps and signatures`
		}
	}

	return (
		<>
			<div className="mb-6">
				<InputField meta={documentFields.id} type="hidden" />
				<InputField meta={documentFields.documentType} type="hidden" />

				{/* Document Header */}
				<div className="mb-3">
					<div className="flex items-center gap-2">
						<DocumentIcon className="h-5 w-5 text-primary" />
						<h3 className="font-semibold text-base">
							{getDocumentTypeName()}
							{OPTIONAL_DOCUMENT_TYPES.includes(documentType) && (
								<span className="font-normal text-muted-foreground">
									{' '}
									(Optional)
								</span>
							)}
						</h3>
					</div>
					<p className="mt-1 text-xs text-muted-foreground">
						{getDocumentHint()}
					</p>
				</div>

				{/* Two Column Layout - Current doc 20%, Upload section 80% */}
				<div className="grid grid-cols-1 md:grid-cols-[1fr_4fr] gap-4 rounded-lg border border-gray-200 bg-gray-50 p-4">
					{/* Left Column - Current Document */}
					{existingDocumentUrl ? (
						<div className="space-y-3">
							{isPhoto ? (
								<div
									className="relative overflow-hidden rounded-lg border-2 border-gray-200 bg-white shadow-sm cursor-pointer hover:shadow-md transition-shadow"
									onClick={() => setShowCurrentPreview(true)}
								>
									<img
										src={existingDocumentUrl}
										alt="Current photo"
										className="w-full h-auto object-contain"
										style={{ maxHeight: '200px' }}
									/>
									<div className="absolute inset-0 flex items-center justify-center bg-black bg-opacity-0 hover:bg-opacity-10 transition-all">
										<Eye className="h-6 w-6 text-white opacity-0 hover:opacity-100" />
									</div>
								</div>
							) : (
								<div className="flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-gray-300 bg-white p-6 text-center" style={{ minHeight: '200px' }}>
									<DocumentIcon className="h-12 w-12 text-gray-400 mb-2" />
									<p className="text-sm text-gray-600 mb-3">
										Document uploaded
									</p>
									<Button
										type="button"
										variant="outline"
										size="sm"
										asChild
									>
										<a
											href={existingDocumentUrl}
											target="_blank"
											rel="noopener noreferrer"
											className="flex items-center gap-2"
										>
											<Eye className="h-4 w-4" />
											View Document
										</a>
									</Button>
								</div>
							)}
						</div>
					) : (
						<div className="flex items-center justify-center rounded-lg border-2 border-dashed border-gray-300 bg-white p-6" style={{ minHeight: '200px' }}>
							<div className="text-center text-sm text-gray-500">
								<DocumentIcon className="h-10 w-10 mx-auto mb-2 text-gray-400" />
								No document uploaded yet
							</div>
						</div>
					)}

					{/* Right Column - Upload New */}
					<div className="space-y-3">
						<div className="space-y-2">
							<div className="flex gap-2">
								<div className="flex-1" ref={fileInputRef}>
									{isPhoto ? (
										<CameraFileInputField
											meta={documentFields.file}
											autoComplete="off"
											accept=".png,.jpg,.jpeg"
										/>
									) : (
										<FileInputField
											meta={documentFields.file}
											autoComplete="off"
											accept=".png,.jpg,.jpeg,.pdf"
										/>
									)}
								</div>
								{isPhoto && previewUrl && (
									<Button
										type="button"
										variant="outline"
										onClick={() => setShowPreview(true)}
										className="shrink-0"
										title="Preview new photo"
									>
										<Eye className="h-4 w-4" />
									</Button>
								)}
							</div>

							{existingDocumentUrl && (
								<p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
									Leave empty to keep the current document
								</p>
							)}
						</div>
						{isPhoto && (
							<PhotoCheckStatus
								state={photoCheck}
								onPreview={() => setShowPreview(true)}
							/>
						)}
						{documentFields.file.errors && (
							<FieldError>{documentFields.file.errors}</FieldError>
						)}
					</div>
				</div>
			</div>

			{/* New Photo Preview Dialog */}
			{isPhoto && previewUrl && (
				<Dialog open={showPreview} onOpenChange={setShowPreview}>
					<DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
						<DialogHeader>
							<DialogTitle>New Photo Preview</DialogTitle>
						</DialogHeader>
						<div className="mt-4">
							<div className="flex flex-col items-center gap-4">
								<img
									src={previewUrl}
									alt="Preview"
									className="border rounded-lg shadow-lg"
									style={{ width: '100%', maxWidth: '413px' }}
								/>
								<p className="text-sm text-muted-foreground">
									This is your photo as it will be stored, cropped to 35×45mm.
								</p>
							</div>
						</div>
					</DialogContent>
				</Dialog>
			)}

			{/* Current Photo Preview Dialog */}
			{isPhoto && existingDocumentUrl && (
				<Dialog open={showCurrentPreview} onOpenChange={setShowCurrentPreview}>
					<DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
						<DialogHeader>
							<DialogTitle>Current Photo</DialogTitle>
						</DialogHeader>
						<div className="mt-4">
							<div className="flex flex-col items-center gap-4">
								<img
									src={existingDocumentUrl}
									alt="Current photo"
									className="border rounded-lg shadow-lg max-w-full h-auto"
								/>
							</div>
						</div>
					</DialogContent>
				</Dialog>
			)}
		</>
	)
}

export default function EditParticipantRoute() {
	const {
		participant,
		countries,
		issuingCountries,
		southAfricaId,
		titles,
		isFocal,
		allowedParticipantTypes,
	} = useLoaderData<typeof loader>()
	const actionData = useActionData<typeof action>()
	const isPending = useIsPending()

	// Participant type can be changed when editing a rejected request
	// Changing type will reset meeting selections and validate quota
	void isFocal // isFocal is available if needed for conditional UI

	const schema = useMemo(
		() => editParticipantSchema(southAfricaId),
		[southAfricaId],
	)
	const [form, fields] = useForm({
		id: 'edit-participant',
		constraint: getZodConstraint(EditParticipantSchema),
		lastResult: actionData?.result,
		onValidate({ formData }) {
			return parseWithZod(formData, { schema })
		},
		shouldValidate: 'onInput',
		shouldRevalidate: 'onInput',
		defaultValue: {
			participantId: participant.id,
			tenantId: participant.tenantId,
			eventId: participant.eventId,
			participantTypeId: participant.participantTypeId,
			gender: participant.gender,
			titleId: participant.titleId,
			firstName: participant.firstName,
			familyName: participant.familyName,
			dateOfBirth: participant.dateOfBirth,
			nationalityId: participant.nationalityId,
			identityDocumentType: participant.identityDocumentType,
			passportNumber: participant.passportNumber,
			passportExpiry: participant.passportExpiry,
			countryOfIssueId: participant.countryOfIssueId,
			organization: participant.organization,
			jobTitle: participant.jobTitle,
			countryId: participant.countryId,
			city: participant.city,
			email: participant.email,
			telephone: participant.telephone,
			needsVisa: participant.needsVisa,
			needsCarPass: participant.needsCarPass,
			needsCarFromOrganizer: participant.needsCarFromOrganizer,
			// One slot per document type, so a document the participant never
			// uploaded (e.g. the optional invitation letter) can still be added
			documents: DOCUMENT_TYPES.map(documentType => {
				const doc = participant.documents.find(
					d => d.documentType === documentType,
				)
				return {
					id: doc?.id ?? '',
					file: undefined,
					altText: doc?.altText ?? documentTypeLabel(documentType),
					documentType,
				}
			}),
		},
	})

	const documents = fields.documents.getFieldList()
	const isPassport = fields.identityDocumentType.value !== 'NATIONAL_ID'
	const idNumberAsked = asksForIdNumber(
		fields.identityDocumentType.value,
		fields.countryOfIssueId.value,
		southAfricaId,
	)
	const selectedTypeName = allowedParticipantTypes.find(
		pt => pt.id === fields.participantTypeId.value,
	)?.name
	const fixedJobTitle = isSupportStaffType(selectedTypeName)
		? selectedTypeName
		: null

	return (
		<div className="space-y-6">
			<Alert className="border-red-200 bg-red-50 text-red-900">
				<AlertCircle className="h-5 w-5 text-red-600" />
				<AlertDescription className="text-sm">
					<span className="font-semibold">Editing Rejected Request</span>
					<br />
					Please review and update the information below, then resubmit for review.
				</AlertDescription>
			</Alert>

			{form.errors && (
				<Alert variant="destructive">
					<AlertCircle className="h-4 w-4" />
					<AlertDescription>
						<ErrorList errors={form.errors} id={form.errorId} />
					</AlertDescription>
				</Alert>
			)}

			<FormCard
				formId={form.id}
				onSubmit={form.onSubmit}
				encType="multipart/form-data"
				bordered={false}
				buttons={[
					{
						label: 'Update and Resubmit',
						intent: 'save',
						variant: 'default',
						type: 'submit',
						disabled: isPending,
						status: isPending ? 'pending' : (actionData?.result.status ?? 'idle'),
					},
					{
						label: 'Cancel',
						to: `/requests/${participant.id}`,
						type: 'link',
					},
				]}
			>
				<AuthenticityTokenInput />
				<HoneypotInputs />
				<InputField meta={fields.participantId} type="hidden" />
				<InputField meta={fields.tenantId} type="hidden" />
				<InputField meta={fields.eventId} type="hidden" />

				{/* Section 1: General Information */}
				<div className="space-y-4">
					<h2 className="flex items-center gap-2 text-base font-semibold">
						General Information
					</h2>
					<Card>
						<CardContent className="space-y-4 pt-6">
							<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
								<Field>
									<Label htmlFor={fields.firstName.id}>First Name</Label>
									<InputField
										meta={fields.firstName}
										type="text"
										autoCapitalize="words"
										autoCorrect="off"
										spellCheck={false}
									/>
									{fields.firstName.errors && (
										<FieldError>{fields.firstName.errors}</FieldError>
									)}
								</Field>

								<Field>
									<Label htmlFor={fields.familyName.id}>Family Name</Label>
									<InputField
										meta={fields.familyName}
										type="text"
										autoCapitalize="words"
										autoCorrect="off"
										spellCheck={false}
									/>
									{fields.familyName.errors && (
										<FieldError>{fields.familyName.errors}</FieldError>
									)}
								</Field>
							</div>

							<Field>
								<Label htmlFor={fields.gender.id}>Gender</Label>
								<SelectField
									meta={fields.gender}
									items={['MALE', 'FEMALE'].map(gender => ({
										name: gender,
										value: gender,
									}))}
									placeholder="Select"
								/>
								{fields.gender.errors && (
									<FieldError>{fields.gender.errors}</FieldError>
								)}
							</Field>

							<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
								<Field>
									<Label htmlFor={fields.titleId.id}>Title</Label>
									<SelectField
										meta={fields.titleId}
										items={titles.map(title => ({
											name: title.name,
											value: title.id,
										}))}
										placeholder="Select"
									/>
									{fields.titleId.errors && (
										<FieldError>{fields.titleId.errors}</FieldError>
									)}
								</Field>

								<Field>
									<Label htmlFor={fields.dateOfBirth.id}>Date of Birth</Label>
									<DatePickerField meta={fields.dateOfBirth} />
									{fields.dateOfBirth.errors && (
										<FieldError>{fields.dateOfBirth.errors}</FieldError>
									)}
								</Field>
							</div>

							<Field>
								<Label htmlFor={fields.nationalityId.id}>Nationality</Label>
								<SelectField
									meta={fields.nationalityId}
									items={countries.map(country => ({
										name: country.name,
										value: country.id,
									}))}
									placeholder="Select"
								/>
								{fields.nationalityId.errors && (
									<FieldError>{fields.nationalityId.errors}</FieldError>
								)}
							</Field>

							<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
								<Field>
									<Label htmlFor={fields.identityDocumentType.id}>ID Type</Label>
									<SelectField
										meta={fields.identityDocumentType}
										items={[
											{ name: 'Passport', value: 'PASSPORT' },
											{ name: 'National ID', value: 'NATIONAL_ID' },
										]}
										placeholder="Select"
									/>
									{fields.identityDocumentType.errors && (
										<FieldError>{fields.identityDocumentType.errors}</FieldError>
									)}
								</Field>

								{isPassport && (
									<Field>
										<Label htmlFor={fields.countryOfIssueId.id}>
											Country of Issue
										</Label>
										<SelectField
											meta={fields.countryOfIssueId}
											items={issuingCountries.map(country => ({
												name: country.name,
												value: country.id,
											}))}
											placeholder="Select"
										/>
										{fields.countryOfIssueId.errors && (
											<FieldError>{fields.countryOfIssueId.errors}</FieldError>
										)}
									</Field>
								)}

								<Field>
									<Label htmlFor={fields.passportNumber.id}>
										{idNumberAsked ? 'ID Number' : 'Passport Number'}
									</Label>
									<InputField
										meta={fields.passportNumber}
										type="text"
										autoCapitalize="characters"
										autoCorrect="off"
										spellCheck={false}
									/>
									{isPassport && idNumberAsked && (
										<p className="text-xs text-muted-foreground">
											South African passport holders give their ID number
										</p>
									)}
									{fields.passportNumber.errors && (
										<FieldError>{fields.passportNumber.errors}</FieldError>
									)}
								</Field>

								{!idNumberAsked && (
									<Field>
										<Label htmlFor={fields.passportExpiry.id}>Passport Expiry</Label>
										<DatePickerField meta={fields.passportExpiry} />
										{fields.passportExpiry.errors && (
											<FieldError>{fields.passportExpiry.errors}</FieldError>
										)}
									</Field>
								)}
							</div>

							<Field>
								<Label htmlFor={fields.participantTypeId.id}>Participant Type</Label>
								<SelectField
									meta={fields.participantTypeId}
									items={allowedParticipantTypes.map(pt => ({
										name: pt.name,
										value: pt.id,
									}))}
									placeholder="Select participant type"
								/>
								{fields.participantTypeId.errors && (
									<FieldError>{fields.participantTypeId.errors}</FieldError>
								)}
								<p className="text-xs text-muted-foreground">
									Note: Changing participant type will reset your meeting selections.
								</p>
							</Field>
						</CardContent>
					</Card>
				</div>

				{/* Section 2: Professional Information */}
				<div className="space-y-4">
					<h2 className="flex items-center gap-2 text-base font-semibold">
						Professional Information
					</h2>
					<Card>
						<CardContent className="space-y-4 pt-6">
							<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
								<Field>
									<Label htmlFor={fields.organization.id}>Organization</Label>
									<InputField meta={fields.organization} type="text" />
									{fields.organization.errors && (
										<FieldError>{fields.organization.errors}</FieldError>
									)}
								</Field>

								<Field>
									<Label htmlFor={fields.jobTitle.id}>Job Title</Label>
									{fixedJobTitle ? (
										<Input
											id={fields.jobTitle.id}
											name={fields.jobTitle.name}
											value={fixedJobTitle}
											readOnly
											className="bg-muted text-muted-foreground"
										/>
									) : (
										<InputField meta={fields.jobTitle} type="text" />
									)}
									{fields.jobTitle.errors && (
										<FieldError>{fields.jobTitle.errors}</FieldError>
									)}
								</Field>
							</div>

							<Field>
								<Label htmlFor={fields.countryId.id}>Country</Label>
								<SelectField
									meta={fields.countryId}
									items={countries.map(country => ({
										name: country.name,
										value: country.id,
									}))}
									placeholder="Select Your Country"
								/>
								{fields.countryId.errors && (
									<FieldError>{fields.countryId.errors}</FieldError>
								)}
							</Field>

							<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
								<Field>
									<Label htmlFor={fields.city.id}>City</Label>
									<InputField meta={fields.city} type="text" />
									{fields.city.errors && <FieldError>{fields.city.errors}</FieldError>}
								</Field>

								<Field>
									<Label htmlFor={fields.email.id}>Email</Label>
									<InputField meta={fields.email} type="email" />
									{fields.email.errors && (
										<FieldError>{fields.email.errors}</FieldError>
									)}
								</Field>

								<Field>
									<Label htmlFor={fields.telephone.id}>Phone Number</Label>
									<InputField
										meta={fields.telephone}
										type="tel"
										placeholder={PHONE_PLACEHOLDER}
									/>
									<p className="text-xs text-muted-foreground">
										Include the country code
									</p>
									{fields.telephone.errors && (
										<FieldError>{fields.telephone.errors}</FieldError>
									)}
								</Field>
							</div>

						</CardContent>
					</Card>
				</div>

				{/* Section 3: Supporting Documents */}
				<div className="space-y-4">
					<h2 className="flex items-center gap-2 text-base font-semibold">
						Supporting Documents
					</h2>
					<Card>
						<CardContent className="space-y-4 pt-6">
							{documents.map((document, index) => {
								const documentFields = document.getFieldset()
								return (
									<DocumentUploadField
										key={index}
										documentFields={documentFields}
										documentType={documentFields.documentType.value as string}
										existingDocumentId={documentFields.id.value as string | undefined}
									/>
								)
							})}
						</CardContent>
					</Card>
				</div>
			</FormCard>
		</div>
	)
}
