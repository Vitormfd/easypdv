import { supabase } from '../client'
import { isAuthRetryableFetchError, type User } from '@supabase/supabase-js'

export interface AuthUser {
  id: string
  email: string
  name: string
}

export interface SignUpData {
  email: string
  password: string
  name: string
}

export interface SignInData {
  email: string
  password: string
}

function getEmailRedirectTo(): string {
  const configuredUrl = (import.meta.env.VITE_APP_URL || '').trim()
  const baseUrl = configuredUrl || window.location.origin
  return `${baseUrl}/login`
}

/**
 * Sign up new user with email and password
 */
export async function signUp(data: SignUpData): Promise<AuthUser> {
  try {
    // Create auth user
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email: data.email,
      password: data.password,
      options: {
        emailRedirectTo: getEmailRedirectTo(),
        data: {
          name: data.name,
        },
      },
    })

    if (authError) throw authError
    if (!authData.user) throw new Error('Falha ao criar usuário')

    return {
      id: authData.user.id,
      email: authData.user.email || '',
      name: data.name,
    }
  } catch (error) {
    console.error('[Auth] Sign up error:', error)
    throw error
  }
}

/**
 * Sign in user with email and password
 */
export async function signIn(data: SignInData): Promise<AuthUser> {
  try {
    const { data: authData, error } = await supabase.auth.signInWithPassword({
      email: data.email,
      password: data.password,
    })

    if (error) throw error
    if (!authData.user) throw new Error('Falha ao fazer login')

    return {
      id: authData.user.id,
      email: authData.user.email || '',
      name: authData.user.user_metadata?.name || authData.user.email || 'Usuário',
    }
  } catch (error) {
    console.error('[Auth] Sign in error:', error)
    throw error
  }
}

/**
 * Sign out current user
 */
export async function signOut(): Promise<void> {
  try {
    const { error } = await supabase.auth.signOut()
    if (error) throw error
  } catch (error) {
    console.error('[Auth] Sign out error:', error)
    throw error
  }
}

function toAuthUser(user: Pick<User, 'id' | 'email' | 'user_metadata'>): AuthUser {
  return {
    id: user.id,
    email: user.email || '',
    name: user.user_metadata?.name || user.email || 'Usuário',
  }
}

function isOfflineError(error: unknown): boolean {
  return isAuthRetryableFetchError(error) || (typeof navigator !== 'undefined' && navigator.onLine === false)
}

/**
 * Usuário da sessão salva neste aparelho, sem consultar o servidor.
 * O Supabase guarda a sessão em `sb-<projeto>-auth-token`. Sem internet, um
 * token expirado não pode ser renovado e `getSession()` volta vazio, mas a
 * loja precisa continuar vendendo.
 */
export function getStoredSessionUser(): AuthUser | null {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !/^sb-.+-auth-token$/.test(key)) continue
      const parsed = JSON.parse(localStorage.getItem(key) || 'null')
      const user = parsed?.user ?? parsed?.currentSession?.user
      if (user?.id) return toAuthUser(user)
    }
  } catch {
    // sessão ilegível: trata como deslogado
  }
  return null
}

/**
 * Get current authenticated user.
 * Com internet, confirma a sessão no servidor. Sem internet, usa a sessão
 * salva no aparelho para o sistema abrir e continuar vendendo.
 */
export async function getCurrentUser(): Promise<AuthUser | null> {
  try {
    const { data: { session }, error: sessionError } = await supabase.auth.getSession()
    const localUser = session?.user ? toAuthUser(session.user) : null

    if (!localUser) {
      return sessionError && isOfflineError(sessionError) ? getStoredSessionUser() : null
    }

    const { data: { user }, error } = await supabase.auth.getUser()
    if (user) return toAuthUser(user)
    if (error && isOfflineError(error)) return localUser
    return null
  } catch (error) {
    if (isOfflineError(error)) return getStoredSessionUser()
    console.error('[Auth] Get current user error:', error)
    return null
  }
}

/**
 * Get current session
 */
export async function getCurrentSession() {
  try {
    const { data: { session }, error } = await supabase.auth.getSession()

    if (error) throw error
    return session
  } catch (error) {
    console.error('[Auth] Get session error:', error)
    return null
  }
}

/**
 * Listen to auth state changes
 */
export function onAuthStateChange(
  callback: (user: AuthUser | null) => void
): () => void {
  const { data: { subscription } } = supabase.auth.onAuthStateChange(
    async (event, session) => {
      if (session?.user) {
        callback({
          id: session.user.id,
          email: session.user.email || '',
          name: session.user.user_metadata?.name || session.user.email || 'Usuário',
        })
      } else {
        callback(null)
      }
    }
  )

  return () => {
    subscription?.unsubscribe()
  }
}

/**
 * Update user metadata (name, etc)
 */
export async function updateUserProfile(updates: { name?: string }): Promise<AuthUser> {
  try {
    const { data, error } = await supabase.auth.updateUser({
      data: updates,
    })

    if (error) throw error
    if (!data.user) throw new Error('Falha ao atualizar perfil')

    return {
      id: data.user.id,
      email: data.user.email || '',
      name: updates.name || data.user.user_metadata?.name || 'Usuário',
    }
  } catch (error) {
    console.error('[Auth] Update profile error:', error)
    throw error
  }
}
