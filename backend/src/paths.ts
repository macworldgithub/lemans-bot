import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Works from src/ (tsx) and dist/ (compiled): both sit one level below the backend root.
const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');
export const KNOWLEDGE_DIR = path.join(REPO_ROOT, 'knowledge');
export const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
