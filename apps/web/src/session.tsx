import type { MeDto } from '@cie/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { api, ApiError } from './api';

interface SessionValue {
  me: MeDto | null;
  loading: boolean;
  error: unknown;
  refresh: () => Promise<unknown>;
  signOut: () => Promise<void>;
  can: (permission: string) => boolean;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.me();
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    retry: false,
    staleTime: 60_000,
  });

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      // Keep the `me` query (its observer drives the router); drop every cached page of tenant data.
      queryClient.setQueryData(['me'], null);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    }
  }, [queryClient]);

  const me = query.data ?? null;
  const value: SessionValue = {
    me,
    loading: query.isPending,
    error: query.error,
    refresh: () => query.refetch(),
    signOut,
    can: (permission) => me?.permissions.includes(permission) ?? false,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/**
 * Query keys for tenant data start with the organization, so a cached page or a late response from
 * one tenant's session can never be read under another tenant (Phase B), even if it arrives after a
 * sign-out and sign-in.
 */
export function useOrgKey(): (...parts: unknown[]) => unknown[] {
  const { me } = useSession();
  const org = me?.organization.id ?? 'signed-out';
  return useCallback((...parts: unknown[]) => ['org', org, ...parts], [org]);
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside SessionProvider');
  return value;
}
