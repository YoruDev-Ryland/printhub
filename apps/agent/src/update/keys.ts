import { AGENT_RELEASE_KEYS } from '@printhub/shared';

/**
 * The keys this agent accepts releases from: the release keys, plus the throwaway key of CI's update test builds.
 * The executable build replaces PRINTHUB_BUILD_TEST_RELEASE_KEY with a literal, empty for release builds, so a
 * released agent never trusts anything but AGENT_RELEASE_KEYS whatever its environment says.
 */
export function trustedReleaseKeys(): readonly string[] {
  const test = process.env.PRINTHUB_BUILD_TEST_RELEASE_KEY;
  return test ? [...AGENT_RELEASE_KEYS, test] : AGENT_RELEASE_KEYS;
}
