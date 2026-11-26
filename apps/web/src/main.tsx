import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Placeholder so the web package builds and typechecks; the review UI replaces this.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <h1>Document Review</h1>
  </StrictMode>,
);
