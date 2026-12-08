import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ServiceDescriptorSchema, type ServiceDescriptor } from './domain.js';

/** Reads `services/<dir>/service.yaml` descriptors from the target repo. */
export function loadServices(target: string): ServiceDescriptor[] {
  const dir = join(target, 'services');
  if (!existsSync(dir)) return [];
  const out: ServiceDescriptor[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, entry.name, 'service.yaml');
    if (entry.isDirectory() && existsSync(f)) out.push(ServiceDescriptorSchema.parse(parse(readFileSync(f, 'utf8'))));
  }
  return out;
}
