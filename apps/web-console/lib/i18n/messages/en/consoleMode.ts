export const consoleMode = {
  label: 'Console mode',
  standard: 'Standard',
  standardFull: 'Standard (Daily)',
  standardDesc: 'Clean, zero-tuning workspace keeping daily chat, Bots, Obsidian, Daydream, Sidechat, and A2UI.',
  lab: 'Lab',
  labFull: 'Lab (Experimental)',
  labDesc: 'Unlock all experimental settings, Software Factory, Swarm orchestration, domain packs, and advanced ops.',
  switchToLab: 'Switch to Lab mode',
  switchToStandard: 'Switch to Standard mode',
  currentBadge: 'Current: {mode}',
  searchLabBadge: 'Lab only',
  searchLabBanner: 'Search matched experimental settings. Switch to Lab mode to enable and manage them.',
  searchLabEntryHint: 'This setting belongs to Lab mode',
  searchSwitchToLab: 'Switch to Lab mode'
};

export const behaviorPresets = {
  title: 'Behavior presets',
  keywords: 'behavior preset steady frugal explore balanced cost deep turns thinking effort',
  desc: 'Pick an Agent working style without tuning low-level knobs; changes take effect immediately.',
  apply: 'Apply preset',
  applying: 'Applying…',
  applied: 'Applied "{name}" preset',
  active: 'Active',
  custom: 'Custom',
  customHint: 'Low-level settings were customized manually. Pick a preset anytime to reapply.',
  saveFailed: 'Could not apply preset. Please try again.',
  steady: {
    name: 'Steady',
    tagline: 'Balanced and reliable for everyday work',
    desc: 'Uses moderate thinking depth and turn limits to balance quality, speed, and cost for daily chat and routine tasks.'
  },
  frugal: {
    name: 'Frugal',
    tagline: 'Tighter turns and thinking to save tokens',
    desc: 'Caps turn counts and context budget to cut unnecessary tool round-trips, ideal for quick Q&A and cost-sensitive work.'
  },
  explore: {
    name: 'Deep explore',
    tagline: 'Deeper reasoning and wider step limits for hard problems',
    desc: 'Raises reasoning effort, tool exploration, and turn budgets so the Agent can investigate thoroughly on complex debugging and research.'
  }
};

export const editionMode = {
  title: 'Edition & modules',
  keywords: 'standard lab edition profile mode module factory multi-agent domains self-heal device',
  desc: 'Switch between Standard and Lab editions, or opt into individual experimental modules while staying in Standard mode.',
  profileLabel: 'Active edition',
  standardTitle: 'Standard edition',
  standardDesc: 'Runs core chat, Bots, Obsidian, Daydream, Sidechat, and A2UI without idle experimental schedulers.',
  labTitle: 'Lab edition',
  labDesc: 'Enables all experimental settings, Software Factory, multi-agent orchestration, domain packs, and advanced diagnostics.',
  source: {
    kv: 'Saved setting',
    env: 'Environment',
    default: 'Default'
  },
  modulesTitle: 'Optional lab modules',
  modulesHint: 'Opt into individual modules while in Standard mode; all modules are active in Lab mode.',
  allActiveInLab: 'All active in Lab edition',
  saved: 'Saved, takes effect immediately',
  saveFailed: 'Could not save edition profile. Please try again.',
  loadFailed: 'Could not load edition profile; using local console mode.',
  modules: {
    'multi-agent': {
      title: 'Multi-agent orchestration',
      desc: 'Enables Swarm, Orchestrator workflows, DeepResearch, and team topology views.'
    },
    factory: {
      title: 'Software Factory',
      desc: 'Enables repository automation pipelines, workspace scheduling, and factory run views.'
    },
    'eval-and-extend': {
      title: 'Evaluation & extensions',
      desc: 'Enables dynamic tools, external discovery, Jev evolution, Langfuse tracing, and advanced tuning.'
    },
    domains: {
      title: 'Domain packs (SRE / Stock)',
      desc: 'Enables installed vertical Agent personas and read-only domain tools such as SRE and stock analysis.'
    },
    device: {
      title: 'Device & app control',
      desc: 'Enables local computer use (LCU), macOS app control, and other direct desktop automation tools.'
    },
    'self-heal': {
      title: 'Self-heal & evolution ops',
      desc: 'Enables background self-healing, isolated test-and-fix runs, regression monitoring, and release ops.'
    }
  }
};
