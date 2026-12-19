import type { InitialState } from '../shared/types'

/**
 * Plexo Babak (personal fork): crash reporting is removed, not merely switched off.
 * There is no Sentry SDK in this build and nothing here ever opens a network
 * connection. The exports stay so callers that report a failure keep compiling;
 * a failure is simply not sent anywhere.
 */
export function reportingAvailability(): InitialState['reportingAvailability'] {
  return 'unconfigured'
}

export async function setReporting(on: boolean): Promise<void> {
  void on
  // Deliberately nothing: reporting cannot be turned on in this build.
}

export function observeExit(): void {
  // No run marker: an unclean exit is nobody else's business.
}

export function reportFailure(operation: string, cause: unknown): void {
  void operation
  void cause
  // Deliberately nothing: failures stay on this computer.
}
