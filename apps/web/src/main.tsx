import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DocumentList } from "./pages/DocumentList";
import { queryClient } from "./query";
import { Link, useRoute } from "./router";
import "./styles.css";

function App() {
  const route = useRoute();
  return (
    <>
      <header className="topbar">
        <Link to="/" className="brand">
          Document Review
        </Link>
      </header>
      <main>
        {route.page === "list" && <DocumentList />}
        {route.page === "notFound" && <p>Page not found.</p>}
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
