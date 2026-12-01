/**
 * Maps a PR's changed files to configured services, and expands to the
 * services they integrate with so the predictor can reason about contracts
 * across service boundaries.
 */
import type { Service } from "../types.js";

export interface ServiceMapping {
  /** Services whose code the PR changes. */
  touched: Service[];
  /** Neighbours of touched services (either direction of integratesWith), excluding touched ones. */
  integration: Service[];
  /** True when no file matched any service path and we fell back to repo-level or all services. */
  fallback: boolean;
}

const norm = (p: string): string => p.replace(/^\.?\/+/, "").replace(/\/+$/, "");

function ownsFile(svc: Service, file: string): boolean {
  if (!svc.path) return true;
  const prefix = norm(svc.path);
  return prefix === "" || file === prefix || file.startsWith(`${prefix}/`);
}

export function mapFilesToServices(services: Service[], repo: string, files: string[]): ServiceMapping {
  const repoServices = services.filter((s) => s.repo?.toLowerCase() === repo.toLowerCase());
  const paths = files.map(norm);
  let touched = repoServices.filter((s) => paths.some((f) => ownsFile(s, f)));
  let fallback = false;
  if (!touched.length) {
    // PR touches no service-owned path (e.g. root tooling): attribute to the repo's services, else everything.
    touched = repoServices.length ? repoServices : services;
    fallback = true;
  }
  const touchedNames = new Set(touched.map((s) => s.name));
  const neighbours = new Set<string>();
  for (const s of services) {
    if (touchedNames.has(s.name)) s.integratesWith.forEach((n) => neighbours.add(n));
    else if (s.integratesWith.some((n) => touchedNames.has(n))) neighbours.add(s.name);
  }
  const integration = services.filter((s) => neighbours.has(s.name) && !touchedNames.has(s.name));
  return { touched, integration, fallback };
}
