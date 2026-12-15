import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { api } from "./api";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
      gcTime: 30 * 60_000,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);

// Idle warm-up after first paint: pull the lazy secondary-view chunks and the
// settings payload so opening Settings / Skills / Plugins / Graph never pays the
// cold Suspense-fallback or network round-trip cost.
const warmUpSecondaryViews = (): void => {
  void import("./components/SettingsView");
  void import("./components/SkillsView");
  void import("./components/PluginsView");
  void import("./components/LiveMeshGraph");
  void queryClient.prefetchQuery({
    queryKey: ["settings"],
    queryFn: api.getSettings,
    staleTime: 30_000,
  });
};

if (typeof window.requestIdleCallback === "function") {
  window.requestIdleCallback(warmUpSecondaryViews);
} else {
  window.setTimeout(warmUpSecondaryViews, 800);
}
