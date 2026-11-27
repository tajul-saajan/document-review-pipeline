import type {
  DocumentDetailDto,
  DocumentSummaryDto,
  ReviewRequestDto,
  ReviewResultDto,
} from "@lomi/contracts";

// Same origin in dev (Vite proxy) and in compose (nginx), so the API needs no CORS.
const BASE = "/api";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: { field: string; message: string }[] };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  if (res.ok) return (await res.json()) as T;
  const body = (await res.json().catch(() => ({}))) as ErrorBody;
  const details = body.error?.details?.map((d) => d.message).join("; ");
  const message = details || body.error?.message || `Request failed (${res.status})`;
  throw new ApiError(res.status, body.error?.code ?? "UNKNOWN", message);
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export const api = {
  listDocuments: () => request<DocumentSummaryDto[]>("/documents"),

  getDocument: (id: string, version?: number) =>
    request<DocumentDetailDto>(
      `/documents/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`,
    ),

  uploadDocument: (form: { type: string; title?: string; file: File }) => {
    const data = new FormData();
    data.set("type", form.type);
    if (form.title) data.set("title", form.title);
    data.set("file", form.file);
    return request<DocumentSummaryDto>("/documents", { method: "POST", body: data });
  },

  uploadVersion: (id: string, file: File) => {
    const data = new FormData();
    data.set("file", file);
    return request<DocumentSummaryDto>(`/documents/${encodeURIComponent(id)}/versions`, {
      method: "POST",
      body: data,
    });
  },

  retry: (id: string) =>
    request<DocumentSummaryDto>(`/documents/${encodeURIComponent(id)}/retry`, { method: "POST" }),

  review: (valueId: string, body: ReviewRequestDto) =>
    request<ReviewResultDto>(`/values/${encodeURIComponent(valueId)}/review`, json("POST", body)),
};
