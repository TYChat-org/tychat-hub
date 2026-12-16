/**
 * XPR-Server 内核入口。
 * @see docs/server-plugin-kernel.md
 */

export { ServerKernel, PLUGIN_DIR_NAME, PermissionError } from './kernel.js';
export {
  SERVER_API_VERSION,
  MAX_MANIFEST_BYTES,
  KNOWN_PERMISSIONS,
  PIPELINE_STAGES,
  resolveInside,
  validateManifest,
  parseManifestFile,
} from './manifest.js';
