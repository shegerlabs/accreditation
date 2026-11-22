import { AlertTriangle, CheckCircle, Loader2, XCircle } from 'lucide-react'
import { useEffect, useState, type RefObject } from 'react'
import { useAuthenticityToken } from 'remix-utils/csrf/react'
import { PHOTO_CHECK_PATH, type PhotoCheckResult } from '~/utils/passport-photo'

export type PhotoCheckState =
	| { status: 'idle' }
	| { status: 'checking' }
	| { status: 'unavailable' }
	| { status: 'done'; result: PhotoCheckResult }

/**
 * Sends a photo to the server checks as soon as it is picked or taken in any
 * file input inside `containerRef`, and returns the outcome.
 */
export function usePhotoCheck(
	containerRef: RefObject<HTMLElement>,
	enabled: boolean,
): PhotoCheckState {
	const csrf = useAuthenticityToken()
	const [state, setState] = useState<PhotoCheckState>({ status: 'idle' })

	useEffect(() => {
		if (!enabled) return
		const container = containerRef.current
		if (!container) return

		let controller: AbortController | undefined
		const handleChange = async (event: Event) => {
			const input = event.target
			if (!(input instanceof HTMLInputElement) || input.type !== 'file') return

			controller?.abort()
			const file = input.files?.[0]
			if (!file) {
				setState({ status: 'idle' })
				return
			}

			controller = new AbortController()
			const { signal } = controller
			setState({ status: 'checking' })

			const body = new FormData()
			body.append('photo', file)
			body.append('csrf', csrf)
			try {
				const response = await fetch(PHOTO_CHECK_PATH, {
					method: 'POST',
					body,
					signal,
				})
				if (!response.headers.get('content-type')?.includes('json')) {
					throw new Error(`Photo check returned ${response.status}`)
				}
				const result = (await response.json()) as PhotoCheckResult
				if (!signal.aborted) setState({ status: 'done', result })
			} catch {
				// Offline, rate limited or a server error: the form still checks
				// the photo on submit.
				if (!signal.aborted) setState({ status: 'unavailable' })
			}
		}

		container.addEventListener('change', handleChange)
		return () => {
			container.removeEventListener('change', handleChange)
			controller?.abort()
		}
	}, [containerRef, enabled, csrf])

	return state
}

export function PhotoCheckStatus({
	state,
	onPreview,
}: {
	state: PhotoCheckState
	onPreview: () => void
}) {
	if (state.status === 'idle') return null

	if (state.status === 'checking') {
		return (
			<p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" aria-hidden />
				Checking your photo…
			</p>
		)
	}

	if (state.status === 'unavailable') {
		return (
			<p className="mt-2 text-sm text-muted-foreground">
				We couldn&apos;t check this photo right now. It will be checked when you
				submit.
			</p>
		)
	}

	const { result } = state
	if (!result.ok) {
		return (
			<p
				role="alert"
				className="mt-2 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
			>
				<XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
				{result.message}
			</p>
		)
	}

	return (
		<div className="mt-2 flex items-start gap-3">
			<button
				type="button"
				onClick={onPreview}
				className="shrink-0 overflow-hidden rounded-md border bg-white"
				title="View your photo"
			>
				<img
					src={result.preview}
					alt="You, cropped as it will be stored"
					width={72}
					height={93}
				/>
			</button>
			{result.warnings.length === 0 ? (
				<p className="flex items-center gap-2 text-sm text-green-700">
					<CheckCircle className="h-4 w-4 shrink-0" aria-hidden />
					Your photo looks good.
				</p>
			) : (
				<div
					role="status"
					className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
				>
					<p className="flex items-center gap-2 font-medium">
						<AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
						You can continue, but this photo may be rejected:
					</p>
					<ul className="mt-1 list-disc pl-6">
						{result.warnings.map(warning => (
							<li key={warning}>{warning}</li>
						))}
					</ul>
				</div>
			)}
		</div>
	)
}

/** The stored crop, when the check produced one. */
export function photoCheckPreview(state: PhotoCheckState) {
	return state.status === 'done' && state.result.ok
		? state.result.preview
		: null
}
