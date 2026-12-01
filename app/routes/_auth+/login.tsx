import { getFormProps, useForm, type SubmissionResult } from '@conform-to/react'
import { getZodConstraint, parseWithZod } from '@conform-to/zod'
import {
	ActionFunctionArgs,
	LoaderFunctionArgs,
	redirect,
} from '@remix-run/node'
import {
	Form,
	json,
	Link,
	useActionData,
	useFetcher,
	useLoaderData,
	useSearchParams,
} from '@remix-run/react'
import { AuthenticityTokenInput } from 'remix-utils/csrf/react'
import { HoneypotInputs } from 'remix-utils/honeypot/react'
import { safeRedirect } from 'remix-utils/safe-redirect'
import { z } from 'zod'
import { CheckboxField } from '~/components/conform/CheckboxField'
import { InputField } from '~/components/conform/InputField'
import { ErrorList, Field, FieldError } from '~/components/forms'
import { Card } from '~/components/ui/card'
import { Label } from '~/components/ui/label'
import { StatusButton } from '~/components/ui/status-button'
import { login, requireAnonymous, sessionKey } from '~/utils/auth.server'
import {
	rememberMeSessionKey,
	twoFAVerificationType,
	unverifiedSessionIdKey,
} from '~/utils/constants'
import { prisma } from '~/utils/db.server'
import { checkHoneypot } from '~/utils/honeypot.server'
import { useIsPending } from '~/utils/misc'
import { sessionStorage } from '~/utils/session.server'
import { EmailSchema, UsernameSchema } from '~/utils/validations'
import {
	getRedirectToUrl,
	shouldRequestTwoFA,
	verifySessionStorage,
} from '~/utils/verification.server'

export const LoginFormSchema = z.object({
	username: UsernameSchema,
	password: z.string({ required_error: 'Password is required' }),
	remember: z.boolean().optional(),
	redirectTo: z.string().optional(),
})

// Mirrors the schema of the /signup action, which the new-account form posts to.
const SignupStartSchema = z.object({
	email: EmailSchema,
	redirectTo: z.string().optional(),
})

export async function loader({ request }: LoaderFunctionArgs) {
	await requireAnonymous(request)

	// Signup is only possible while an event is open for registration.
	const publishedEventCount = await prisma.event.count({
		where: { status: 'PUBLISHED' },
	})

	return json({ registrationOpen: publishedEventCount > 0 })
}

export async function action({ request }: ActionFunctionArgs) {
	await requireAnonymous(request)
	const formData = await request.formData()
	checkHoneypot(formData)

	const submission = await parseWithZod(formData, {
		schema: intent =>
			LoginFormSchema.transform(async (data, ctx) => {
				if (intent !== null) return { ...data, session: null }

				try {
					const session = await login({
						username: data.username,
						password: data.password,
						request,
					})

					if (!session) {
						ctx.addIssue({
							code: z.ZodIssueCode.custom,
							message: 'Invalid username or password',
						})
						return z.NEVER
					}

					return { ...data, session }
				} catch (error) {
					// Handle lockout errors
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message:
							error instanceof Error
								? error.message
								: 'An error occurred during login',
					})
					return z.NEVER
				}
			}),
		async: true,
	})

	if (submission.status !== 'success' || !submission.value.session) {
		return json(
			{ result: submission.reply({ hideFields: ['password'] }) },
			{ status: submission.status === 'error' ? 400 : 200 },
		)
	}

	const { session, remember, redirectTo } = submission.value

	if (await shouldRequestTwoFA({ request, userId: session.userId })) {
		const verifySession = await verifySessionStorage.getSession()
		verifySession.set(unverifiedSessionIdKey, session.id)
		verifySession.set(rememberMeSessionKey, remember)

		const redirectUrl = getRedirectToUrl({
			request,
			target: session.userId,
			type: twoFAVerificationType,
			redirectTo,
		})

		return redirect(redirectUrl.toString(), {
			headers: {
				'set-cookie': await verifySessionStorage.commitSession(verifySession),
			},
		})
	} else {
		const cookieSession = await sessionStorage.getSession(
			request.headers.get('cookie'),
		)
		cookieSession.set(sessionKey, session.id)

		return redirect(safeRedirect(redirectTo), {
			headers: {
				'set-cookie': await sessionStorage.commitSession(cookieSession, {
					expires: remember ? session.expirationDate : undefined,
				}),
			},
		})
	}
}

const headingClass = 'text-2xl font-semibold leading-none tracking-tight'
const linkClass =
	'rounded-sm underline underline-offset-4 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'

export default function LoginRoute() {
	const { registrationOpen } = useLoaderData<typeof loader>()
	const actionData = useActionData<typeof action>()
	const isPending = useIsPending()
	const [searchParams] = useSearchParams()
	const redirectTo = searchParams.get('redirectTo')
	const [form, fields] = useForm({
		id: 'login-form',
		constraint: getZodConstraint(LoginFormSchema),
		lastResult: actionData?.result,
		onValidate({ formData }) {
			return parseWithZod(formData, { schema: LoginFormSchema })
		},
		// Clearing an error on blur moves the submit button under the pointer.
		shouldRevalidate: 'onInput',
		defaultValue: {
			redirectTo,
		},
	})

	return (
		<div className="flex min-h-full items-center justify-center p-4">
			<Card className="mx-auto w-full max-w-3xl overflow-hidden">
				<div className="grid md:grid-cols-2">
					<section
						aria-labelledby="new-account-heading"
						className="flex flex-col gap-6 border-b bg-muted/50 p-6 md:border-b-0 md:border-r"
					>
						{registrationOpen ? (
							<SignupStart redirectTo={redirectTo} />
						) : (
							<div className="grid gap-1.5">
								<h2 id="new-account-heading" className={headingClass}>
									New here?
								</h2>
								<p className="text-sm text-muted-foreground">
									You need an account to log in, but no events are open for
									registration right now. Check back later or contact your
									organization&apos;s focal person.
								</p>
							</div>
						)}
					</section>

					<section
						aria-labelledby="login-heading"
						className="flex flex-col gap-6 p-6"
					>
						<div className="grid gap-1.5">
							<h2 id="login-heading" className={headingClass}>
								Have an account?
							</h2>
							<p className="text-sm text-muted-foreground">
								Log in with your username and password.
							</p>
						</div>
						<Form className="grid gap-4" method="POST" {...getFormProps(form)}>
							<AuthenticityTokenInput />
							<HoneypotInputs />
							<InputField meta={fields.redirectTo} type="hidden" />

							<Field>
								<Label htmlFor={fields.username.id}>Username</Label>
								<InputField
									meta={fields.username}
									type="text"
									autoComplete="username"
									autoCapitalize="none"
									spellCheck={false}
								/>
								{fields.username.errors && (
									<FieldError>{fields.username.errors}</FieldError>
								)}
							</Field>

							<Field>
								<Label htmlFor={fields.password.id}>Password</Label>
								<InputField
									meta={fields.password}
									type="password"
									autoComplete="current-password"
								/>
								{fields.password.errors && (
									<FieldError>{fields.password.errors}</FieldError>
								)}
							</Field>

							<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
								<div className="flex items-center gap-2">
									<CheckboxField meta={fields.remember} />
									<Label htmlFor={fields.remember.id}>Remember me</Label>
								</div>
								<Link
									to="/forgot-password"
									className={`ml-auto text-sm ${linkClass}`}
								>
									Forgot your password?
								</Link>
							</div>

							{form.errors?.length ? (
								<div
									id={form.errorId}
									role="alert"
									className="grid gap-1 rounded-md border border-red-600/30 bg-red-600/5 p-3 text-sm"
								>
									<p className="font-medium text-red-600">
										{form.errors.join(' ')}
									</p>
									<p className="text-muted-foreground">
										Log in with the username you chose, not your email address.
										If you haven&apos;t created an account yet, create one
										first.
									</p>
								</div>
							) : null}

							<StatusButton
								className="w-full"
								status={isPending ? 'pending' : (form.status ?? 'idle')}
								type="submit"
								disabled={isPending}
							>
								Log in
							</StatusButton>
						</Form>
					</section>
				</div>
			</Card>
		</div>
	)
}

function SignupStart({ redirectTo }: { redirectTo: string | null }) {
	const fetcher = useFetcher<{ result: SubmissionResult }>()
	const isPending = fetcher.state !== 'idle'
	// A rate-limited request comes back as plain text, not a submission result.
	const lastResult =
		typeof fetcher.data === 'object' ? fetcher.data?.result : undefined
	const [form, fields] = useForm({
		id: 'signup-start-form',
		constraint: getZodConstraint(SignupStartSchema),
		lastResult,
		onValidate({ formData }) {
			return parseWithZod(formData, { schema: SignupStartSchema })
		},
		shouldRevalidate: 'onInput',
		defaultValue: {
			redirectTo,
		},
	})

	return (
		<>
			<div className="grid gap-1.5">
				<h2 id="new-account-heading" className={headingClass}>
					New here?
				</h2>
				<p className="text-sm text-muted-foreground">
					Create an account first. Start with your email address.
				</p>
			</div>
			<fetcher.Form
				method="POST"
				action="/signup"
				className="grid gap-4"
				{...getFormProps(form)}
			>
				<AuthenticityTokenInput />
				<HoneypotInputs />
				<InputField meta={fields.redirectTo} type="hidden" />
				<Field>
					<Label htmlFor={fields.email.id}>Email address</Label>
					<InputField
						meta={fields.email}
						type="email"
						autoComplete="email"
						autoCapitalize="none"
						spellCheck={false}
					/>
					{fields.email.errors && (
						<FieldError>{fields.email.errors}</FieldError>
					)}
				</Field>
				<ErrorList
					errors={
						typeof fetcher.data === 'string' ? [fetcher.data] : form.errors
					}
					id={form.errorId}
				/>
				<StatusButton
					variant="outline"
					className="w-full bg-background"
					status={isPending ? 'pending' : 'idle'}
					type="submit"
					disabled={isPending}
				>
					Create account
				</StatusButton>
			</fetcher.Form>
			<p className="text-sm text-muted-foreground md:mt-auto">
				We&apos;ll email you a code. After that you choose the username and
				password you log in with.
			</p>
		</>
	)
}
