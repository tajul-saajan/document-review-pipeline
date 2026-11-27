import { QueryClient } from "@tanstack/react-query";

// Polling only runs while an extraction is queued or running; extractions take seconds, so 2s
// keeps the status current without a push channel.
export const POLL_MS = 2000;

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: true },
  },
});
