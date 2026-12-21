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

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside SessionProvider');
  return value;
}
