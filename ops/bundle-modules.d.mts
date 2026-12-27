import type { Plugin } from 'vite'

export function listModules(root: string): { plugin: Plugin, files(): string[] }
export function checkModules(files: string[], options?: {
  staging?: boolean
  root?: string
  read?: (file: string) => Promise<string>
}): Promise<string[]>
