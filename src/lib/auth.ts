export type Role = 'user' | 'admin' | 'super_admin'

export interface AuthUser {
  id: string
  email: string
  displayName: string
  emailVerified: boolean
  roles: Role[]
  locale: 'en' | 'my'
}

type UserResponse = { user: AuthUser }

type ApiError = { error?: string }

export class AuthApiError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code)
  }
}

function csrfToken(): string | undefined {
  const cookie = document.cookie.split('; ').find((entry) => entry.startsWith('capdub_csrf='))
  return cookie?.slice('capdub_csrf='.length)
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  const csrf = csrfToken()
  if (csrf) headers.set('X-CSRF-Token', csrf)
  const response = await fetch(path, { ...init, headers, credentials: 'include' })
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as ApiError
    throw new AuthApiError(payload.error ?? 'REQUEST_FAILED', response.status)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export const authApi = {
  current: () => request<UserResponse>('/api/v1/auth/me'),
  register: (email: string, password: string, displayName: string) => request<{ status: string }>('/api/v1/auth/register', { method: 'POST', body: JSON.stringify({ email, password, displayName }) }),
  login: (email: string, password: string) => request<UserResponse>('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request<void>('/api/v1/auth/logout', { method: 'POST' }),
  verifyEmail: (token: string) => request<{ status: string }>(`/api/v1/auth/verify-email?token=${encodeURIComponent(token)}`),
  forgotPassword: (email: string) => request<{ status: string }>('/api/v1/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token: string, password: string) => request<{ status: string }>('/api/v1/auth/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) }),
  updateProfile: (displayName: string, locale: 'en' | 'my') => request<UserResponse>('/api/v1/auth/profile', { method: 'PATCH', body: JSON.stringify({ displayName, locale }) }),
}
