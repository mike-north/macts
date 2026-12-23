import { configDefaults, defineConfig } from 'vitest/config'

/**
 * Splits a package's tests by where they can run.
 *
 * A test file that needs macOS (it spawns `osascript`, reads a real macOS
 * path alias such as /var -> /private/var, or is gated on
 * `process.platform === 'darwin'`) is named `*.macos.test.ts`. Every other
 * test file runs on any POSIX system.
 *
 * - Default: runs every test file except `*.macos.test.ts`. CI runs this on
 *   Linux, which is much cheaper and faster than macOS.
 * - `MACTS_TEST_PLATFORM=macos`: runs only `*.macos.test.ts`. CI runs this on
 *   a macOS runner, and developers on a Mac can run it the same way.
 *
 * To run both on a Mac: `pnpm test && MACTS_TEST_PLATFORM=macos pnpm test`.
 */
export function platformConfig() {
  const macosOnly = process.env['MACTS_TEST_PLATFORM'] === 'macos'
  return defineConfig({
    test: {
      passWithNoTests: true,
      // Hosted Linux runners have two cores and run several Nx tasks at once, so a test
      // that takes about a second locally can pass 5 s there. The root vitest.config.ts is not read by packages.
      testTimeout: 20000,
      hookTimeout: 20000,
      include: macosOnly ? ['src/**/*.macos.test.ts'] : configDefaults.include,
      exclude: macosOnly
        ? configDefaults.exclude
        : [...configDefaults.exclude, '**/*.macos.test.ts'],
    },
  })
}
