import { useEffect, useState, useCallback, useRef } from 'react'
import {
  getCurrentUser,
  onAuthStateChange,
  signOut as authSignOut,
  type AuthUser,
} from '@/lib/supabase/services/auth'
import { syncWithSupabase } from '@/lib/supabase/sync'
import { setStorageOwner } from '@/lib/persist'

export function useAuth() {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const unsubscribeRef = useRef<(() => void) | null>(null)

  // Initialize session on mount
  useEffect(() => {
    const initAuth = async () => {
      setLoading(true)
      const currentUser = await getCurrentUser()
      if (currentUser) {
        // Carrega os dados locais desta conta antes de mostrar qualquer tela.
        await setStorageOwner(currentUser.id)
      }
      setUser(currentUser)
      // Os dados locais já estão carregados: a tela abre na hora e a
      // sincronização segue em segundo plano (na primeira vez pode demorar).
      setLoading(false)
      if (currentUser) {
        void syncWithSupabase({ force: true })
      }

      // Subscribe to auth changes
      unsubscribeRef.current = onAuthStateChange(async (authUser) => {
        if (authUser) await setStorageOwner(authUser.id)
        setUser(authUser)
        if (authUser) {
          void syncWithSupabase()
        }
      })
    }

    initAuth()

    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current()
      }
    }
  }, [])

  const signOut = useCallback(async () => {
    try {
      await authSignOut()
      setUser(null)
    } catch (error) {
      console.error('[Hook] Sign out error:', error)
      throw error
    }
  }, [])

  return {
    user,
    loading,
    isAuthenticated: user !== null,
    signOut,
  }
}
