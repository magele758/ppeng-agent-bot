export const goals = {
  stageEstimate: 'Estimated next stage: {cost} USD',
  attention: 'Goal needs your attention', addBudget: 'Add budget to this goal (USD)', addAttempts: 'Add execution attempts', extend: 'Extend this goal’s limits', extendHint: 'Keeps past usage and results. Resume when ready.',
  attemptUsage: 'Attempts {used}/{max}', durableVerification: 'Verified against goal evidence',
  history: 'Goal history', historyEmpty: 'No finished goals yet', historyError: 'Could not load goal history',
  title: 'Goals and progress', empty: 'No goals yet. Progress appears here when you request a task.', loading: 'Loading goals…',
  settings: 'Goal settings', concurrency: 'Maximum concurrent goals', budget: 'Default budget per goal (USD)',
  attempts: 'Maximum execution attempts', noProgress: 'Consecutive no-progress limit', preference: 'Execution preference', save: 'Save goal settings',
  saved: 'Saved. Applies to subsequent scheduling immediately.', error: 'Goal operation failed: {error}',
  progress: 'Latest progress', next: 'Next step', reason: 'Selection reason', evidence: 'Results and evidence', blocked: 'Blocker',
  usage: 'Used {cost} / budget {budget} USD', priority: 'Priority', pause: 'Pause', resume: 'Resume', cancel: 'Cancel', verify: 'Accept completion',
  reject: 'Send back', rejectReason: 'Reason', rejectReasonPlaceholder: 'Optional: what is still missing', rejectSubmit: 'Confirm send-back', rejectDismiss: 'Back',
  draining: 'Actions are still finishing. Further work is no longer being dispatched.', target: 'Goal for the next message', automatic: 'Determine automatically',
  setPriority: 'Update priority',
  alias: 'Alias {alias}', moveUp: 'Move up', moveDown: 'Move down', replaceText: 'Replace with', replaceSubmit: 'Replace and rerun',
  replaceHint: 'Keeps the alias. The old execution stops and work continues from the new text. Other goals stay as they are.',
  status: { queued: 'Queued', running: 'Running', waiting: 'Waiting', blocked: 'Blocked', paused: 'Paused', pending_review: 'Result returned (not automatically verified)', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' },
  strategy: { browser: 'Browser operations', computer: 'Desktop operations', deep_research: 'Deep research', auto: 'Automatic', direct: 'Main Bot', subagent: 'Subagent', bot_delegate: 'Bot delegation', ptc: 'Programmatic orchestration (PTC)', team_dag: 'Team task graph', swarm: 'Swarm pipeline' }
};
