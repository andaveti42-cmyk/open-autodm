'use client';

/**
 * AppProviders - wraps the app with all client-side providers.
 *
 * Providers included:
 *   1. ThemeProvider - existing dark/light mode provider (unchanged)
 *   2. QueryClientProvider - TanStack Query for server state caching
 *   3. Supabase auth listener - keeps Zustand store in sync with session
 *
 * This is a Client Component because it sets up listeners and providers that
 * require browser APIs. The children (which may be Server Components) are
 * passed through unaffected.
 */

import { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from './ThemeProvider';
import { createBrowserClient } from '@/lib/supabase';
import { useAccountStore, useAuthStore } from '@/lib/store';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60 * 1000, // 60 seconds
      retry: 1,
    },
  },
});

function AuthListener() {
  const { setAuth, clearAuth } = useAuthStore();

  useEffect(() => {
    const supabase = createBrowserClient();

    let active=true;
    let observed=false;
    let owner:string|null|undefined;
    const apply=(session:import('@supabase/supabase-js').Session|null)=>{
      const id=session?.user.id ?? null;
      if (owner !== undefined && id !== owner) {
        queryClient.clear();
        useAccountStore.getState().setActiveAccount(null);
      }
      owner=id;
      if(session) setAuth(session.user,session);
      else clearAuth();
    };
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      observed=true;
      if(active) apply(session);
    });
    void supabase.auth.getSession().then(({data:{session}})=>{
      if(active && !observed) apply(session);
    });
    return () => { active=false; subscription.unsubscribe(); };
  }, [setAuth, clearAuth]);

  return null;
}

interface AppProvidersProps {
  children: React.ReactNode;
}

export function AppProviders({ children }: AppProvidersProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
        <AuthListener />
        {children}
      </ThemeProvider>
    </QueryClientProvider>
  );
}
