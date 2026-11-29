import type { Request } from "express";

// Global request augmentation keeps auth typing consistent across middleware/controllers.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- global augmentation requires a namespace
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        role: string;
      };
    }
  }
}

// Alias preserved for backward-compatible imports.
export type AuthenticatedRequest = Request;

export interface PaginationParams {
  page: number;
  limit: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
