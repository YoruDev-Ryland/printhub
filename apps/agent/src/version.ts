/**
 * The agent's version, sent in `hello`. Kept equal to package.json's by a test. The executable build replaces
 * PRINTHUB_BUILD_VERSION with a literal (empty for release builds; CI's update test builds throwaway versions).
 */
export const VERSION = process.env.PRINTHUB_BUILD_VERSION || '0.3.0';
