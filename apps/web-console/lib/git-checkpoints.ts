export interface GitCheckpointSettings {
  enabled: boolean;
  maxCheckpointsPerSession: number;
  capturePreRewindSnapshot: boolean;
}

export const DEFAULT_GIT_CHECKPOINT_SETTINGS: GitCheckpointSettings = {
  enabled: false,
  maxCheckpointsPerSession: 30,
  capturePreRewindSnapshot: true,
};

/** Values offered in the Lab. The API accepts any whole number from 1 to 200. */
export const GIT_CHECKPOINT_RETENTION_CHOICES = [10, 30, 50, 100, 200] as const;

/** Offered values plus the saved one, so a value set through the API still shows as selected. */
export function gitCheckpointRetentionOptions(current: number): Array<{ value: string; label: string }> {
  const values = new Set<number>([...GIT_CHECKPOINT_RETENTION_CHOICES, current]);
  return [...values].sort((a, b) => a - b).map((value) => ({ value: String(value), label: String(value) }));
}
