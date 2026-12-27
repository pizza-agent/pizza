import { createContext } from "react";

export const OpenWorkspaceContext = createContext<((cwd: string) => Promise<void>) | null>(null);
